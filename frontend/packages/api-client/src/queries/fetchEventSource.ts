/**
 * 基于 `fetch` + `ReadableStream` 的 `EventSourceLike` 实现（R24）。
 *
 * ## 为什么不用原生 `EventSource`
 *
 * 后端的鉴权链只认 `Authorization: Bearer <token>` 请求头（`jianti_api/deps.py::current_claims`），
 * refresh token 那条 httpOnly cookie 的作用域被限定在 `/api/auth`（不会发给
 * `/api/documents/.../events`）。浏览器原生 `EventSource` **不能**自定义请求头——拿不到
 * access token，这条流会永远 401；而 `SseWithPollingFallback` 的轮询兜底也走同一套鉴权，
 * 于是整个功能只能靠轮询硬撑。
 *
 * 所以这里用 `fetch` 自己收 SSE 帧。请求经 `apiFetch` 发出，`Authorization`/`X-Tenant-Id`、
 * 重试、401→静默刷新全部照常生效。**不要**在后续阶段把这里"简化"回 `new EventSource(url)`，
 * 也不要把 token 塞进 query string（会进浏览器历史与服务端访问日志）。
 *
 * ## 解析的帧格式
 *
 * 对齐后端生产者 `jianti_api/sse.py` + `sse_starlette.ServerSentEvent.encode()`：
 *
 * - 行分隔符默认是 CRLF（`sse_starlette` 的 `DEFAULT_SEPARATOR = "\r\n"`），这里
 *   `\r\n`/`\r`/`\n` 三种都认；
 * - 一帧形如 `id: <seq>\r\n` + `event: <kind>\r\n` + 每行数据 `data: <line>\r\n` +
 *   结尾一个空行（`\r\n`）；`data:` 多行时用 `\n` 拼接后作为 payload；
 * - 心跳（`ping=15`）是注释行 `: ping - <timestamp>\r\n\r\n`——以 `:` 开头，忽略；
 * - 具名事件按 `event:` 名派发给对应监听器；没有 `event:` 行时派发给 `message` 监听器。
 *
 * ## 失败必须"出声"
 *
 * `SseWithPollingFallback` 靠 `error` 监听器累加失败次数来决定何时降级轮询——静默失败
 * 会让降级永不触发。因此响应非 2xx、流意外结束、读取抛异常，一律派发一次 `error` 事件；
 * 只有调用方自己 `close()` 造成的 `AbortError` 不上报。
 */
import { apiFetch, type ApiFetchOptions } from "../http";

import type { EventSourceLike } from "./sse";

/** 与 `apiFetch` 同签名。默认就是 `apiFetch`；测试可注入假实现来控制时序/失败。 */
export type FetchEventSourceFetch = (path: string, options?: ApiFetchOptions) => Promise<Response>;

export interface FetchEventSourceOptions {
  /**
   * 发起请求的实现，默认 `apiFetch`（自动带 Bearer/租户头、幂等重试、401→静默刷新）。
   * 注入点只服务于测试，业务代码不要传。
   */
  fetchImpl?: FetchEventSourceFetch;
}

/** 一帧的解析中间态。 */
interface FrameState {
  eventName: string | null;
  dataLines: string[];
}

function newFrameState(): FrameState {
  return { eventName: null, dataLines: [] };
}

/**
 * 建一个 `EventSourceLike`：立即发请求、后台读流。
 *
 * 依赖自由、import 期无副作用——不发请求、不注册全局（照 `sse.ts` 的纪律）。
 */
export function createFetchEventSource(
  url: string,
  options: FetchEventSourceOptions = {},
): EventSourceLike {
  const fetchImpl = options.fetchImpl ?? apiFetch;
  const listeners = new Map<string, Set<(event: MessageEvent) => void>>();
  const abortController = new AbortController();
  let closed = false;

  const dispatch = (type: string, data: string | undefined): void => {
    if (closed) return;
    const set = listeners.get(type);
    if (!set || set.size === 0) return;
    // 监听器集合可能在派发过程中被改动（removeEventListener），先快照一份。
    const event = { type, data } as MessageEvent;
    for (const listener of [...set]) listener(event);
  };

  const emitError = (): void => dispatch("error", undefined);

  async function pump(): Promise<void> {
    let frame = newFrameState();

    const flushFrame = (): void => {
      const hasFrame = frame.eventName !== null || frame.dataLines.length > 0;
      const type = frame.eventName ?? "message";
      const data = frame.dataLines.join("\n");
      frame = newFrameState();
      if (hasFrame) dispatch(type, data);
    };

    try {
      const response = await fetchImpl(url, {
        headers: { Accept: "text/event-stream" },
        signal: abortController.signal,
      });
      if (closed) return;
      if (!response.ok || response.body === null) {
        emitError();
        return;
      }

      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";

      for (;;) {
        const { done, value } = await reader.read();
        if (closed) return;
        if (done) {
          // 没有 close() 就走到流末尾 = 连接被对端/代理掐断，算一次失败。
          emitError();
          return;
        }
        buffer += decoder.decode(value, { stream: true });

        for (;;) {
          const lineEnd = buffer.search(/[\r\n]/);
          if (lineEnd === -1) break;
          const line = buffer.slice(0, lineEnd);
          const terminatorLength =
            buffer[lineEnd] === "\r" && buffer[lineEnd + 1] === "\n" ? 2 : 1;
          buffer = buffer.slice(lineEnd + terminatorLength);

          if (line === "") {
            flushFrame();
            continue;
          }
          if (line.startsWith(":")) continue; // 注释 / keep-alive ping

          const colon = line.indexOf(":");
          const field = colon === -1 ? line : line.slice(0, colon);
          let fieldValue = colon === -1 ? "" : line.slice(colon + 1);
          if (fieldValue.startsWith(" ")) fieldValue = fieldValue.slice(1);

          if (field === "event") frame.eventName = fieldValue;
          else if (field === "data") frame.dataLines.push(fieldValue);
          // id / retry 及其余字段忽略——Last-Event-ID 重连语义本阶段不做。
        }
      }
    } catch {
      // close() 触发的 AbortError 不上报；其余（网络/解码/读取）都算失败。
      if (!closed) emitError();
    }
  }

  void pump();

  return {
    addEventListener(type: string, listener: (event: MessageEvent) => void): void {
      let set = listeners.get(type);
      if (!set) {
        set = new Set();
        listeners.set(type, set);
      }
      set.add(listener);
    },
    removeEventListener(type: string, listener: (event: MessageEvent) => void): void {
      listeners.get(type)?.delete(listener);
    },
    close(): void {
      // 先置 closed 再 abort：abort 会让 in-flight 的 read() 以 AbortError 拒绝，
      // 但 `closed` 已经为真，catch 与派发都会静默退出。
      closed = true;
      abortController.abort();
      listeners.clear();
    },
  };
}
