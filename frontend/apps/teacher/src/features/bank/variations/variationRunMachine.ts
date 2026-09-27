/**
 * 变式生成对话框的状态机（纯 reducer，docs/rebuild/11 §4.1、Task 16 brief；换键策略照旧 `QuestionBank.tsx:414-451`）。
 *
 * 生成是**同步 POST**（R1）：`useVariationRun` 在 POST 期间按幂等键轮询 `GET /variation-runs/by-key/{key}`，
 * 两路结果都以事件喂进来——谁先到谁生效，后到的被忽略（`phase !== "running"` 或键已经换掉）。
 *
 * 幂等键的去留是这台机器的核心：
 * - 打开对话框生成新键（`newIdempotencyKey()` = `crypto.randomUUID()`，36 位）；
 * - **保留键**：409 且同键运行还在 `generating|validating|reviewing`（继续轮询等它出结果）、POST 网络错误（服务端
 *   照样跑完，轮询 / 重试用同一个键拿缓存，不重复计费）、网络失败后 30 s 都没看到运行（「网络中断，请重试」，
 *   重试即幂等重放——这时 `pendingReplay`，对话框锁住参数，因为服务端重放只认键、不看参数）；
 * - **换新键**：其余 409、其余 POST 失败、轮询到 `failed`/`complete`/`cancelled`——这个键在服务端已经用掉了，
 *   再用它只会撞 409。
 *
 * reducer 必须是纯的：需要换键的事件由调用方带上备用的 `nextKey`（不换键时直接丢掉）；POST / 轮询事件带上它们
 * 发出时的 `key`，与当前键对不上就忽略——防止上一次尝试迟到的结果污染这一次；时间也由调用方带进来（`now`）。
 *
 * 网络中断的判定**按时间**而不是按轮询次数：一次失败的轮询要经过 `http.ts` 的 GET 重试（约 7.5 s 退避），离线时
 * 请求可能根本发不出去，数次数会拖到几分钟甚至永远不动。`useVariationRun` 在 POST 网络失败后每秒派发一次 `TICK`，
 * 距「最近一次确认运行还在」（POST 网络失败的那一刻，之后每轮询到一次进行中的运行就推到那一刻）满 30 s → 网络中断。
 *
 * **计时器停顿过就不下结论**：标签页在后台被节流（Chrome 隐藏 5 分钟后链式计时器一分钟才醒一次）、被冻结、电脑休眠时，
 * 轮询与 TICK 会在同一次唤醒里一起到——轮询刚发出去、还没回来，TICK 先拿着「60 s 前」的时间下了结论，随后回来的
 * `generating` 又被忽略。所以记下看门狗最近一次被服务的时刻（TICK 或轮询，取较晚者，`watchdogServicedAt`）：
 * 距它超过 `3 × NETWORK_TICK_MS`（停顿过）时，这一下只把计时重新起算（`networkErrorAt = now`，让恢复后的轮询说话），
 * 正常节奏里的那一下才按 30 s 判定。时间用单调时钟（hook 里是 `performance.now()`），只比相对差值。
 */
import { ApiError, type VariationRunOut, type components } from "@jianti/api-client";

import { describeBankError } from "../bankErrors";

export type VariationRunStatus = components["schemas"]["VariationRunStatus"];

export type VariationRunPhase = "editing" | "running" | "reviewing" | "accepting" | "done" | "failed";

export interface VariationRunError {
  code: string;
  message: string;
}

export interface VariationRunState {
  phase: VariationRunPhase;
  /** 这一次（或下一次）POST 用的幂等键。 */
  key: string;
  run: VariationRunOut | null;
  /** 轮询到的真实阶段（进度条的当前步）；进入 reviewing 后是 `awaiting_teacher`。 */
  stage: VariationRunStatus | null;
  error: VariationRunError | null;
  /** 勾选的候选 id，始终按候选顺序（= 入库后的题号顺序）。 */
  selected: string[];
  /**
   * POST 已经结束却没拿到结果、只能靠轮询的那一刻（ms）：POST 网络错误，或 409「同键正在生成」；之后每轮询到一次
   * 进行中的运行就推到那一刻。`null` = POST 还在途（它自己会带回结果）。距它满 `NETWORK_FALLBACK_MS` 仍没看到运行
   * → 网络中断（否则轮询一直失败时对话框会永远停在 running、又不能关）。
   */
  networkErrorAt: number | null;
  /** 看门狗最近一次被服务（TICK 或轮询）的时刻；和上一次隔得太久 = 计时器停顿过，这一下不下结论。 */
  watchdogServicedAt: number | null;
  /** 失败但**保留了键**（网络中断）：这个键可能已经在服务端生成了结果，重试只能原样重放，参数不能再改。 */
  pendingReplay: boolean;
}

export type VariationRunEvent =
  | { type: "START" }
  | { type: "POLLED"; key: string; run: VariationRunOut | null; nextKey: string; now: number }
  | { type: "POST_OK"; key: string; run: VariationRunOut }
  | { type: "POST_CONFLICT"; key: string; status: string; message: string; nextKey: string; now: number }
  | { type: "POST_FAILED"; key: string; code: string; message: string; nextKey: string }
  | { type: "POST_NETWORK_ERROR"; key: string; now: number }
  | { type: "TICK"; now: number }
  | { type: "TOGGLE"; candidateId: string }
  | { type: "ACCEPT" }
  | { type: "ACCEPTED" }
  | { type: "ACCEPT_FAILED"; code: string; message: string }
  | { type: "REPLAY_RESUMED"; key: string; run: VariationRunOut; now: number }
  | { type: "RESET"; nextKey: string };

/** 后端 `GenerateVariationsRequest.idempotencyKey` 的正则（全局约束）。 */
export const IDEMPOTENCY_KEY_PATTERN = /^[A-Za-z0-9_-]{16,100}$/;

/** 轮询间隔。 */
export const POLL_INTERVAL_MS = 1500;
/** POST 网络失败后多久还没看到运行就判网络中断；`useVariationRun` 每 `NETWORK_TICK_MS` 派发一次 `TICK` 检查。 */
export const NETWORK_FALLBACK_MS = 30_000;
export const NETWORK_TICK_MS = 1000;
/** 看门狗两次被服务之间超过它 = 计时器停顿过（后台节流 / 冻结 / 休眠）。 */
export const WATCHDOG_GAP_MS = 3 * NETWORK_TICK_MS;
export const NETWORK_INTERRUPTED_MESSAGE = "网络中断，请重试";
/**
 * 待重放（`pendingReplay`）时关闭前那一次按键查（`useVariationRun.checkReplayBeforeClose`，
 * final-review 残留轮 item 4）的上限：一次尝试（不重试，`http.ts` 默认的 5 次退避会让每个控件在
 * 断网时锁住 7.5 s 以上却没有任何反馈），约 5 s 没回来就 abort，按查不到处理（关闭对话框）。
 */
export const REPLAY_CHECK_TIMEOUT_MS = 5_000;

const IN_PROGRESS: ReadonlySet<string> = new Set<VariationRunStatus>(["generating", "validating", "reviewing"]);

/** 别处已经处理掉这批（另一个标签页采用 / 放弃了）：文案照后端 `_replay` 的同名两句。 */
const HANDLED_ELSEWHERE: Readonly<Partial<Record<VariationRunStatus, string>>> = {
  complete: "这批候选题已经处理完成",
  cancelled: "这批候选题已经放弃，请重新发起",
};

export function isRunInProgress(status: string): boolean {
  return IN_PROGRESS.has(status);
}

/** 幂等键：优先 `crypto.randomUUID()`；非安全上下文（http 局域网访问）没有它时退回 `getRandomValues` 的 32 位十六进制。 */
export function newIdempotencyKey(): string {
  if (typeof globalThis.crypto.randomUUID === "function") return globalThis.crypto.randomUUID();
  const bytes = globalThis.crypto.getRandomValues(new Uint8Array(16));
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

export function initialVariationRunState(key: string): VariationRunState {
  return {
    phase: "editing",
    key,
    run: null,
    stage: null,
    error: null,
    selected: [],
    networkErrorAt: null,
    watchdogServicedAt: null,
    pendingReplay: false,
  };
}

/**
 * 运行失败的文案：有 `errorCode` 就按 code 走 `describeBankError`（`model_timeout` 等有固定文案，
 * `variation_rejected` 透传服务端原因）；没有 code 用服务端 `error`，再没有给通用文案。
 */
function describeRunFailure(run: VariationRunOut): VariationRunError {
  if (!run.errorCode) return { code: "variation_failed", message: run.error || "变式题生成失败" };
  return {
    code: run.errorCode,
    message: describeBankError(new ApiError(run.errorCode, 0, run.error ?? "", {})),
  };
}

function toReviewing(state: VariationRunState, run: VariationRunOut): VariationRunState {
  return {
    ...state,
    phase: "reviewing",
    run,
    stage: run.status,
    error: null,
    selected: run.candidates.map((candidate) => candidate.id),
    networkErrorAt: null,
    watchdogServicedAt: null,
    pendingReplay: false,
  };
}

/** 失败；`key` 与当前键相同 = 保留了键（只有网络中断会这样）→ `pendingReplay`。 */
function toFailed(state: VariationRunState, error: VariationRunError, key: string): VariationRunState {
  return {
    ...state,
    phase: "failed",
    key,
    error,
    networkErrorAt: null,
    watchdogServicedAt: null,
    pendingReplay: key === state.key,
  };
}

/** 开始（或重新开始）看门狗计时：POST 已结束却没拿到结果，或刚确认过运行还在。 */
function armWatchdog(state: VariationRunState, now: number): VariationRunState {
  return { ...state, networkErrorAt: now, watchdogServicedAt: now };
}

/**
 * 看门狗被服务一次（TICK，或一次没看到运行的轮询）：
 * - 没在计时（POST 还在途）→ 不变；
 * - 距上一次被服务超过 `WATCHDOG_GAP_MS`（计时器停顿过）→ 不下结论，从现在重新起算；
 * - 满 30 s 没看到运行 → 网络中断（保留键，重试即幂等重放）；
 * - 否则只记下这次被服务的时刻。
 */
function serviceWatchdog(state: VariationRunState, now: number): VariationRunState {
  if (state.networkErrorAt === null) return state;
  const lastServiced = state.watchdogServicedAt ?? state.networkErrorAt;
  if (now - lastServiced > WATCHDOG_GAP_MS) return armWatchdog(state, now);
  if (now - state.networkErrorAt >= NETWORK_FALLBACK_MS) {
    return toFailed(state, { code: "network_interrupted", message: NETWORK_INTERRUPTED_MESSAGE }, state.key);
  }
  return { ...state, watchdogServicedAt: now };
}

function applyPolled(state: VariationRunState, run: VariationRunOut | null, nextKey: string, now: number): VariationRunState {
  // 运行还不存在（或这次轮询失败了）：POST 还在途就只是还没建好；POST 已结束则交给看门狗。
  if (run === null) return serviceWatchdog(state, now);
  if (isRunInProgress(run.status)) {
    // 看到运行还在跑：在计时的话从这一刻重新算。
    if (state.networkErrorAt !== null) return { ...armWatchdog(state, now), stage: run.status };
    if (state.stage === run.status) return state;
    return { ...state, stage: run.status };
  }
  if (run.status === "awaiting_teacher") return toReviewing(state, run);
  if (run.status === "failed") return toFailed(state, describeRunFailure(run), nextKey);
  return toFailed(
    state,
    { code: "variation_run_state_conflict", message: HANDLED_ELSEWHERE[run.status] ?? "这批候选题当前不可用，请重新生成" },
    nextKey,
  );
}

export function variationRunReducer(state: VariationRunState, event: VariationRunEvent): VariationRunState {
  switch (event.type) {
    case "START":
      if (state.phase !== "editing" && state.phase !== "failed") return state;
      return { ...initialVariationRunState(state.key), phase: "running" };

    case "POLLED":
    case "POST_OK":
    case "POST_CONFLICT":
    case "POST_FAILED":
    case "POST_NETWORK_ERROR": {
      if (state.phase !== "running" || event.key !== state.key) return state;
      switch (event.type) {
        case "POLLED":
          return applyPolled(state, event.run, event.nextKey, event.now);
        case "POST_OK":
          return toReviewing(state, event.run);
        case "POST_CONFLICT":
          // 同键运行还在跑：保留键、继续轮询，由轮询把它带到 reviewing / failed；POST 已结束，看门狗从现在开始计时。
          if (isRunInProgress(event.status)) return armWatchdog(state, event.now);
          return toFailed(state, { code: "idempotency_conflict", message: event.message }, event.nextKey);
        case "POST_FAILED":
          return toFailed(state, { code: event.code, message: event.message }, event.nextKey);
        case "POST_NETWORK_ERROR":
          return armWatchdog(state, event.now);
      }
      return state;
    }

    case "TICK":
      if (state.phase !== "running") return state;
      return serviceWatchdog(state, event.now);

    case "TOGGLE": {
      if (state.phase !== "reviewing" || !state.run) return state;
      const ids = state.run.candidates.map((candidate) => candidate.id);
      if (!ids.includes(event.candidateId)) return state;
      const next = new Set(state.selected);
      if (next.has(event.candidateId)) next.delete(event.candidateId);
      else next.add(event.candidateId);
      return { ...state, selected: ids.filter((id) => next.has(id)) };
    }

    case "ACCEPT":
      if (state.phase !== "reviewing" || state.selected.length === 0) return state;
      return { ...state, phase: "accepting", error: null };

    case "ACCEPTED":
      if (state.phase !== "accepting") return state;
      return { ...state, phase: "done" };

    case "ACCEPT_FAILED":
      if (state.phase !== "accepting") return state;
      return { ...state, phase: "reviewing", error: { code: event.code, message: event.message } };

    case "RESET":
      if (state.phase === "running" || state.phase === "accepting") return state;
      return initialVariationRunState(event.nextKey);

    case "REPLAY_RESUMED": {
      // 待重放（网络中断保留键）时，教师点了关闭：`useVariationRun.checkReplayBeforeClose` 按键
      // 做了最后一次 GET，用这个事件把结果喂回来。键对不上、或已经不是 pendingReplay 的 failed
      // （比如同时从别处换了键）就忽略——和其他事件一样防一手迟到的结果。
      if (state.phase !== "failed" || !state.pendingReplay || event.key !== state.key) return state;
      // 候选已经就绪：走 `toReviewing`——和轮询在 running 阶段发现 awaiting_teacher 是同一个转换。
      if (event.run.status === "awaiting_teacher") return toReviewing(state, event.run);
      // 还在跑：回到 running 让轮询接手，顺手把看门狗重新计时（这次 GET 本身就是一次「确认运行
      // 还在」，等价于轮询在计时期间看到进行中的运行、把 networkErrorAt 推到现在）。
      if (isRunInProgress(event.run.status)) {
        return armWatchdog(
          { ...state, phase: "running", stage: event.run.status, error: null, pendingReplay: false },
          event.now,
        );
      }
      // failed / complete / cancelled：这个键没有可等的了。原样返回——调用方（hook）按「今天的样子」关闭，
      // 不在这里换键（没有人会再用这个键发请求；下一次打开对话框走全新的 `useReducer` 拿到全新的键）。
      return state;
    }
  }
}

/**
 * POST 失败 → 事件（只看 `error.code` / `extra`，不看文案）：
 * - 不是 `ApiError`（fetch 本身抛了）或是没有 RFC7807 信封的 HTTP 错误（`http_error`：网关 502/504 之类，请求可能
 *   已经到了后端、后端不因断连取消）→ 网络错误，保留键，由轮询决定；
 * - `idempotency_conflict` → 冲突，`extra.status` 决定保留还是换键；
 * - 其余 → 失败，文案经 `describeBankError`。
 */
export function postErrorEvent(error: unknown, key: string, nextKey: string, now: number): VariationRunEvent {
  if (!(error instanceof ApiError) || error.code === "http_error") return { type: "POST_NETWORK_ERROR", key, now };
  if (error.code === "idempotency_conflict") {
    const status = typeof error.extra.status === "string" ? error.extra.status : "";
    return { type: "POST_CONFLICT", key, status, message: describeBankError(error), nextKey, now };
  }
  return { type: "POST_FAILED", key, code: error.code, message: describeBankError(error), nextKey };
}

/** 错误的 code（给 `ACCEPT_FAILED` 用）：不是 `ApiError` 就记成网络错误。 */
export function errorCodeOf(error: unknown): string {
  return error instanceof ApiError ? error.code : "network_error";
}
