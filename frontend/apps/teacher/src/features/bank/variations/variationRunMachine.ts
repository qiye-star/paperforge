/**
 * 变式生成对话框的状态机（纯 reducer，docs/rebuild/11 §4.1、Task 16 brief；换键策略照旧 `QuestionBank.tsx:414-451`）。
 *
 * 生成是**同步 POST**（R1）：`useVariationRun` 在 POST 期间按幂等键轮询 `GET /variation-runs/by-key/{key}`，
 * 两路结果都以事件喂进来——谁先到谁生效，后到的被忽略（`phase !== "running"` 或键已经换掉）。
 *
 * 幂等键的去留是这台机器的核心：
 * - 打开对话框生成新键（`newIdempotencyKey()` = `crypto.randomUUID()`，36 位）；
 * - **保留键**：409 且同键运行还在 `generating|validating|reviewing`（继续轮询等它出结果）、POST 网络错误（服务端
 *   照样跑完，轮询 / 重试用同一个键拿缓存，不重复计费）、网络失败后运行一直不出现（重试即幂等重放）；
 * - **换新键**：其余 409、其余 POST 失败、轮询到 `failed`/`complete`/`cancelled`——这个键在服务端已经用掉了，
 *   再用它只会撞 409。
 *
 * reducer 必须是纯的：需要换键的事件由调用方带上备用的 `nextKey`（不换键时直接丢掉）；POST / 轮询事件带上它们
 * 发出时的 `key`，与当前键对不上就忽略——防止上一次尝试迟到的结果污染这一次。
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
  /** 本次 POST 以网络错误结束——之后才开始数「连续 null 轮询」。 */
  postNetworkError: boolean;
  /** POST 网络失败之后连续拿到 null（运行还不存在）的轮询次数。 */
  nullPolls: number;
}

export type VariationRunEvent =
  | { type: "START" }
  | { type: "POLLED"; key: string; run: VariationRunOut | null; nextKey: string }
  | { type: "POST_OK"; key: string; run: VariationRunOut }
  | { type: "POST_CONFLICT"; key: string; status: string; message: string; nextKey: string }
  | { type: "POST_FAILED"; key: string; code: string; message: string; nextKey: string }
  | { type: "POST_NETWORK_ERROR"; key: string }
  | { type: "TOGGLE"; candidateId: string }
  | { type: "ACCEPT" }
  | { type: "ACCEPTED" }
  | { type: "ACCEPT_FAILED"; code: string; message: string }
  | { type: "RESET"; nextKey: string };

/** 后端 `GenerateVariationsRequest.idempotencyKey` 的正则（全局约束）。 */
export const IDEMPOTENCY_KEY_PATTERN = /^[A-Za-z0-9_-]{16,100}$/;

/** 轮询间隔；20 次 = 30 s。 */
export const POLL_INTERVAL_MS = 1500;
export const MAX_NULL_POLLS_AFTER_NETWORK_ERROR = 20;
export const NETWORK_INTERRUPTED_MESSAGE = "网络中断，请重试";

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
    postNetworkError: false,
    nullPolls: 0,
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
    postNetworkError: false,
    nullPolls: 0,
  };
}

function toFailed(state: VariationRunState, error: VariationRunError, key: string): VariationRunState {
  return { ...state, phase: "failed", key, error, postNetworkError: false, nullPolls: 0 };
}

function applyPolled(state: VariationRunState, run: VariationRunOut | null, nextKey: string): VariationRunState {
  if (run === null) {
    // 运行还不存在：POST 还在途就只是还没建好；POST 已网络失败则开始数，连续 20 次 → 网络中断（保留键）。
    if (!state.postNetworkError) return state;
    const nullPolls = state.nullPolls + 1;
    if (nullPolls >= MAX_NULL_POLLS_AFTER_NETWORK_ERROR) {
      return toFailed(state, { code: "network_interrupted", message: NETWORK_INTERRUPTED_MESSAGE }, state.key);
    }
    return { ...state, nullPolls };
  }
  if (isRunInProgress(run.status)) {
    if (state.stage === run.status && state.nullPolls === 0) return state;
    return { ...state, stage: run.status, nullPolls: 0 };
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
          return applyPolled(state, event.run, event.nextKey);
        case "POST_OK":
          return toReviewing(state, event.run);
        case "POST_CONFLICT":
          // 同键运行还在跑：保留键、继续轮询，由轮询把它带到 reviewing / failed。
          if (isRunInProgress(event.status)) return state;
          return toFailed(state, { code: "idempotency_conflict", message: event.message }, event.nextKey);
        case "POST_FAILED":
          return toFailed(state, { code: event.code, message: event.message }, event.nextKey);
        case "POST_NETWORK_ERROR":
          return { ...state, postNetworkError: true, nullPolls: 0 };
      }
      return state;
    }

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
  }
}

/**
 * POST 失败 → 事件（只看 `error.code` / `extra`，不看文案）：
 * - 不是 `ApiError`（fetch 本身抛了）或是没有 RFC7807 信封的 HTTP 错误（`http_error`：网关 502/504 之类，请求可能
 *   已经到了后端、后端不因断连取消）→ 网络错误，保留键，由轮询决定；
 * - `idempotency_conflict` → 冲突，`extra.status` 决定保留还是换键；
 * - 其余 → 失败，文案经 `describeBankError`。
 */
export function postErrorEvent(error: unknown, key: string, nextKey: string): VariationRunEvent {
  if (!(error instanceof ApiError) || error.code === "http_error") return { type: "POST_NETWORK_ERROR", key };
  if (error.code === "idempotency_conflict") {
    const status = typeof error.extra.status === "string" ? error.extra.status : "";
    return { type: "POST_CONFLICT", key, status, message: describeBankError(error), nextKey };
  }
  return { type: "POST_FAILED", key, code: error.code, message: describeBankError(error), nextKey };
}

/** 错误的 code（给 `ACCEPT_FAILED` 用）：不是 `ApiError` 就记成网络错误。 */
export function errorCodeOf(error: unknown): string {
  return error instanceof ApiError ? error.code : "network_error";
}
