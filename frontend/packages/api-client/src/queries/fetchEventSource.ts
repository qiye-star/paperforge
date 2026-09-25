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
 * ## 自动重连（R24 修复）
 *
 * 原生 `EventSource` 在连接断开后会自己按服务器给的 `retry` 间隔重连，**每次失败都会再派发
 * 一次 `error`**。fetch 版没有这个行为，必须显式实现：否则一次流抖动只派发一个 `error` 就
 * 永久停摆，`SseWithPollingFallback` 的失败计数会卡在 1，「连续失败 3 次降级为轮询」永远不
 * 会触发——断了之后既没有 SSE 也没有轮询。
 *
 * 因此这里跑一个重连循环：每次连接尝试失败（非 2xx、`body` 为空、读取抛异常、流在未
 * `close()` 时结束）就派发一次 `error`，按 `reconnectDelaysMs` 退避后重连，**每次失败恰好
 * 一个 `error`**。只有调用方自己 `close()`（包含降级轮询接管时 `SseWithPollingFallback`
 * 调用的 `close()`）才会终止循环——`AbortError` 不算失败，也不上报。降级接管时传输层会被
 * `close()`，所以这个循环在那种情况下自然收敛，不需要在传输层里再设重连次数上限。
 *
 * `apiFetch` 自带的重试语义不受影响：它的重试只包住"拿到响应头"这一步（`response.ok`
 * 直接短路返回），长连接开始读流之后不会再被它缓冲/重发。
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
 * - 具名事件按 `event:` 名派发给对应监听器；没有 `event:` 行时派发给 `message` 监听器；
 * - `\r\n` 横跨 chunk 边界（chunk 正好停在 `\r`）时，把这行整个留到下一个 chunk 再处理，
 *   否则孤立的 `\r` 会被当行尾消费、下一块的 `\n` 被当空行，把一帧劈成两帧。
 */
import { apiFetch, type ApiFetchOptions } from "../http";

import type { EventSourceLike } from "./sse";

/** 与 `apiFetch` 同签名。默认就是 `apiFetch`；测试可注入假实现来控制时序/失败。 */
export type FetchEventSourceFetch = (path: string, options?: ApiFetchOptions) => Promise<Response>;

/**
 * 默认重连退避（毫秒），按序取用，序列耗尽后一直用最后一个值。
 * 与 `http.ts` 的 `apiFetch` 重试同理：退避有上限，但尝试本身不做次数封顶——
 * 循环的终止条件是调用方 `close()`（降级轮询接管时会触发）。
 */
const DEFAULT_RECONNECT_DELAYS_MS = [1000, 2000, 4000] as const;

export interface FetchEventSourceOptions {
  /**
   * 发起请求的实现，默认 `apiFetch`（自动带 Bearer/租户头、幂等重试、401→静默刷新）。
   * 注入点只服务于测试，业务代码不要传。
   */
  fetchImpl?: FetchEventSourceFetch;
  /**
   * 每次失败后到下一次重连之间的退避时长（毫秒），按序取用、序列耗尽后停在最后一个值。
   * 默认 `[1000, 2000, 4000]`。测试注入 `[0]` 可让重连立刻发生、不必等秒级退避。
   */
  reconnectDelaysMs?: readonly number[];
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
 * 建一个 `EventSourceLike`：立即发请求、后台读流，失败自动退避重连。
 *
 * 依赖自由、import 期无副作用——不发请求、不注册全局（照 `sse.ts` 的纪律）。
 */
export function createFetchEventSource(
  url: string,
  options: FetchEventSourceOptions = {},
): EventSourceLike {
  const fetchImpl = options.fetchImpl ?? apiFetch;
  const reconnectDelaysMs = options.reconnectDelaysMs ?? DEFAULT_RECONNECT_DELAYS_MS;
  const listeners = new Map<string, Set<(event: MessageEvent) => void>>();
  const abortController = new AbortController();
  let closed = false;
  let failedAttempts = 0;
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  let resolveReconnectWait: (() => void) | null = null;

  const dispatch = (type: string, data: string | undefined): void => {
    if (closed) return;
    const set = listeners.get(type);
    if (!set || set.size === 0) return;
    // 监听器集合可能在派发过程中被改动（removeEventListener），先快照一份。
    const event = { type, data } as MessageEvent;
    for (const listener of [...set]) listener(event);
  };

  const emitError = (): void => dispatch("error", undefined);

  /** 退避时长：序列耗尽后停在最后一个值（有界退避）。 */
  const backoffDelayMs = (attempt: number): number => {
    const index = Math.min(attempt - 1, reconnectDelaysMs.length - 1);
    return reconnectDelaysMs[index] ?? 0;
  };

  const waitForReconnect = (delayMs: number): Promise<void> =>
    new Promise((resolve) => {
      resolveReconnectWait = resolve;
      reconnectTimer = setTimeout(() => {
        reconnectTimer = null;
        resolveReconnectWait = null;
        resolve();
      }, delayMs);
    });

  /** `close()` 时把还在等的重连叫醒并清掉定时器，避免留下悬空的 async 循环/定时器。 */
  const cancelReconnectWait = (): void => {
    if (reconnectTimer !== null) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
    const resolve = resolveReconnectWait;
    resolveReconnectWait = null;
    resolve?.();
  };

  /**
   * 单次连接尝试：成功拿到响应就把流读到结束。**任何**失败（非 2xx、`body` 为空、
   * 读取抛异常、流在未 `close()` 时结束）都以"函数返回/抛出"表示，不在这里派发 `error`
   * ——计数与派发由 `run()` 统一做，保证"每次失败恰好一个 `error`"。
   */
  async function pumpOnce(): Promise<void> {
    let frame = newFrameState();

    const flushFrame = (): void => {
      const hasFrame = frame.eventName !== null || frame.dataLines.length > 0;
      const type = frame.eventName ?? "message";
      const data = frame.dataLines.join("\n");
      frame = newFrameState();
      if (hasFrame) dispatch(type, data);
    };

    const response = await fetchImpl(url, {
      headers: { Accept: "text/event-stream" },
      signal: abortController.signal,
    });
    if (closed) return;
    if (!response.ok || response.body === null) return; // 失败：交给 run() 上报并重连

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";

    for (;;) {
      const { done, value } = await reader.read();
      if (closed) return;
      if (done) return; // 没有 close() 就走到流末尾 = 连接被对端/代理掐断，算一次失败
      buffer += decoder.decode(value, { stream: true });

      for (;;) {
        const lineEnd = buffer.search(/[\r\n]/);
        if (lineEnd === -1) break;
        // `\r\n` 可能横跨 chunk 边界：chunk 正好停在 `\r` 上时，还不知道下一字节是不是
        // `\n`。把这行（连同尾部的 `\r`）整个留到下一个 chunk 再处理——否则孤立的 `\r`
        // 会被当行尾消费掉，下一块开头的 `\n` 被当成空行，一帧就被劈成两帧。
        if (buffer[lineEnd] === "\r" && lineEnd === buffer.length - 1) break;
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
  }

  /** 连接循环：一次失败 → 一次 `error` → 退避 → 重连，直到调用方 `close()`。 */
  async function run(): Promise<void> {
    for (;;) {
      if (closed) return;

      try {
        await pumpOnce();
      } catch {
        // 网络/读取/解码异常，以及 close() 触发的 AbortError；下面按是否 closed 区分。
      }

      // 调用方 close()（含降级轮询接管）：不算失败、不再上报、不再重连。
      if (closed) return;

      failedAttempts += 1;
      emitError();
      // 失败监听器可能在派发过程中 close() 了（降级轮询就是这么做）——立刻收敛。
      if (closed) return;

      await waitForReconnect(backoffDelayMs(failedAttempts));
    }
  }

  void run();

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
      cancelReconnectWait();
      abortController.abort();
      listeners.clear();
    },
  };
}
