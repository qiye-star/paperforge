/**
 * `variationRunMachine` 纯 reducer 的全部分支（Task 16 brief 规则，照旧 `QuestionBank.tsx:414-451` 的换键策略）：
 * 409 进行中保留键继续轮询、其余失败换新键、网络错误保留键、轮询驱动阶段、POST 网络失败后连续 20 次 null 轮询
 * → 「网络中断，请重试」且保留键；过期键 / 非运行态的事件一律忽略。
 */
import { afterEach, describe, expect, it, vi } from "vitest";

import { ApiError } from "@jianti/api-client";

import { makeCandidate, makeRun, makeRunningRun } from "./variationFixtures";
import {
  IDEMPOTENCY_KEY_PATTERN,
  MAX_NULL_POLLS_AFTER_NETWORK_ERROR,
  NETWORK_INTERRUPTED_MESSAGE,
  initialVariationRunState,
  newIdempotencyKey,
  postErrorEvent,
  variationRunReducer,
  type VariationRunEvent,
  type VariationRunState,
} from "./variationRunMachine";

const K1 = "key-aaaaaaaaaaaaaaaa-1";
const K2 = "key-bbbbbbbbbbbbbbbb-2";

function reduce(state: VariationRunState, ...events: VariationRunEvent[]): VariationRunState {
  return events.reduce(variationRunReducer, state);
}

function running(): VariationRunState {
  return reduce(initialVariationRunState(K1), { type: "START" });
}

function reviewing(run = makeRun()): VariationRunState {
  return reduce(running(), { type: "POST_OK", key: K1, run });
}

function nullPoll(key = K1): VariationRunEvent {
  return { type: "POLLED", key, run: null, nextKey: K2 };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("初始与 START", () => {
  it("初始：editing，带打开对话框时生成的键，其余为空", () => {
    expect(initialVariationRunState(K1)).toEqual({
      phase: "editing",
      key: K1,
      run: null,
      stage: null,
      error: null,
      selected: [],
      postNetworkError: false,
      nullPolls: 0,
    });
  });

  it("START：editing → running，键不变", () => {
    const state = running();
    expect(state.phase).toBe("running");
    expect(state.key).toBe(K1);
  });

  it("START 从 failed 重试：清掉错误、沿用当前键（失败时已经换好的新键 / 网络中断时保留的旧键）", () => {
    const failed = reduce(running(), { type: "POST_FAILED", key: K1, code: "quota_exceeded", message: "额度用完", nextKey: K2 });
    const retried = reduce(failed, { type: "START" });
    expect(retried).toMatchObject({ phase: "running", key: K2, error: null, run: null, stage: null });
  });

  it.each(["running", "reviewing", "accepting", "done"] as const)("START 在 %s 时忽略（同一个对象）", (phase) => {
    const states: Record<typeof phase, VariationRunState> = {
      running: running(),
      reviewing: reviewing(),
      accepting: reduce(reviewing(), { type: "ACCEPT" }),
      done: reduce(reviewing(), { type: "ACCEPT" }, { type: "ACCEPTED" }),
    };
    const state = states[phase];
    expect(variationRunReducer(state, { type: "START" })).toBe(state);
  });
});

describe("POST 结果", () => {
  it("POST_OK → reviewing，候选全部预选（按候选顺序）", () => {
    const run = makeRun({ candidates: [makeCandidate(1), makeCandidate(2), makeCandidate(3)] });
    const state = reduce(running(), { type: "POST_OK", key: K1, run });
    expect(state).toMatchObject({ phase: "reviewing", run, stage: "awaiting_teacher", error: null });
    expect(state.selected).toEqual(["cand-1", "cand-2", "cand-3"]);
  });

  it("POST_OK 带过期的键 → 忽略", () => {
    const state = running();
    expect(variationRunReducer(state, { type: "POST_OK", key: K2, run: makeRun() })).toBe(state);
  });

  it("轮询先一步进了 reviewing，随后到的 POST_OK 忽略（不重置教师的勾选）", () => {
    const polled = reduce(running(), { type: "POLLED", key: K1, run: makeRun(), nextKey: K2 }, { type: "TOGGLE", candidateId: "cand-1" });
    expect(variationRunReducer(polled, { type: "POST_OK", key: K1, run: makeRun() })).toBe(polled);
  });

  it.each(["generating", "validating", "reviewing"])("POST_CONFLICT status=%s（同键正在生成）→ 保持 running、保留键继续轮询", (status) => {
    const state = reduce(running(), { type: "POST_CONFLICT", key: K1, status, message: "同一批变式题正在生成，请稍候", nextKey: K2 });
    expect(state).toMatchObject({ phase: "running", key: K1, error: null });
  });

  it.each(["failed", "cancelled", "complete", ""])("POST_CONFLICT status=%s → failed、换新键", (status) => {
    const state = reduce(running(), { type: "POST_CONFLICT", key: K1, status, message: "这批候选题已经放弃，请重新发起", nextKey: K2 });
    expect(state).toMatchObject({
      phase: "failed",
      key: K2,
      error: { code: "idempotency_conflict", message: "这批候选题已经放弃，请重新发起" },
    });
  });

  it("POST_FAILED → failed、换新键、记下 code 与文案", () => {
    const state = reduce(running(), { type: "POST_FAILED", key: K1, code: "variation_rejected", message: "规则层淘汰过多", nextKey: K2 });
    expect(state).toMatchObject({ phase: "failed", key: K2, error: { code: "variation_rejected", message: "规则层淘汰过多" } });
  });

  it("POST_FAILED 带过期的键 → 忽略（轮询已经判了失败并换了键）", () => {
    const failed = reduce(running(), { type: "POLLED", key: K1, run: makeRunningRun("failed", { errorCode: "model_timeout" }), nextKey: K2 });
    expect(failed.key).toBe(K2);
    const retried = reduce(failed, { type: "START" });
    expect(variationRunReducer(retried, { type: "POST_FAILED", key: K1, code: "x", message: "旧请求", nextKey: "k3-xxxxxxxxxxxxxxxx" })).toBe(retried);
  });

  it("POST_NETWORK_ERROR → 保持 running、保留键（轮询会拿到结果）", () => {
    const state = reduce(running(), { type: "POST_NETWORK_ERROR", key: K1 });
    expect(state).toMatchObject({ phase: "running", key: K1, error: null, postNetworkError: true, nullPolls: 0 });
  });

  it("POST_NETWORK_ERROR 之后轮询仍能驱动到 reviewing（同键缓存）", () => {
    const state = reduce(running(), { type: "POST_NETWORK_ERROR", key: K1 }, nullPoll(), { type: "POLLED", key: K1, run: makeRun(), nextKey: K2 });
    expect(state.phase).toBe("reviewing");
    expect(state.selected).toEqual(["cand-1", "cand-2"]);
  });
});

describe("轮询驱动阶段", () => {
  it("POST 还在途时 null 轮询（运行还没建好）→ 不变（同一个对象）", () => {
    const state = running();
    expect(variationRunReducer(state, nullPoll())).toBe(state);
  });

  it("generating → validating → reviewing：stage 跟着真实阶段走，仍是 running", () => {
    let state = running();
    expect(state.stage).toBeNull();
    for (const status of ["generating", "validating", "reviewing"] as const) {
      state = reduce(state, { type: "POLLED", key: K1, run: makeRunningRun(status), nextKey: K2 });
      expect(state).toMatchObject({ phase: "running", stage: status, key: K1 });
    }
  });

  it("同一阶段重复轮询 → 同一个对象（不引起重渲染）", () => {
    const state = reduce(running(), { type: "POLLED", key: K1, run: makeRunningRun("generating"), nextKey: K2 });
    expect(variationRunReducer(state, { type: "POLLED", key: K1, run: makeRunningRun("generating"), nextKey: K2 })).toBe(state);
  });

  it("轮询到 awaiting_teacher → reviewing，候选全部预选", () => {
    const state = reduce(running(), { type: "POLLED", key: K1, run: makeRun(), nextKey: K2 });
    expect(state).toMatchObject({ phase: "reviewing", stage: "awaiting_teacher", key: K1 });
    expect(state.selected).toEqual(["cand-1", "cand-2"]);
  });

  it("轮询到 failed → failed、换键；文案按 errorCode（僵尸扫描的 variation_run_interrupted）", () => {
    const run = makeRunningRun("failed", { errorCode: "variation_run_interrupted", error: "生成进程意外中断，请重新发起" });
    const state = reduce(running(), { type: "POLLED", key: K1, run, nextKey: K2 });
    expect(state).toMatchObject({
      phase: "failed",
      key: K2,
      error: { code: "variation_run_interrupted", message: "生成进程意外中断，请重新发起" },
    });
  });

  it("轮询到 failed、errorCode 有固定文案（model_timeout）→ 用固定文案，不用服务端 error", () => {
    const run = makeRunningRun("failed", { errorCode: "model_timeout", error: "upstream timeout" });
    const state = reduce(running(), { type: "POLLED", key: K1, run, nextKey: K2 });
    expect(state.error).toEqual({ code: "model_timeout", message: "模型响应超时，可在模型配置里调大超时后重试" });
  });

  it("轮询到 failed、没有 errorCode → 用服务端 error；连 error 都没有给通用文案", () => {
    const withError = reduce(running(), { type: "POLLED", key: K1, run: makeRunningRun("failed", { error: "模型返回为空" }), nextKey: K2 });
    expect(withError.error).toEqual({ code: "variation_failed", message: "模型返回为空" });
    const bare = reduce(running(), { type: "POLLED", key: K1, run: makeRunningRun("failed"), nextKey: K2 });
    expect(bare.error).toEqual({ code: "variation_failed", message: "变式题生成失败" });
  });

  it.each([
    ["complete", "这批候选题已经处理完成"],
    ["cancelled", "这批候选题已经放弃，请重新发起"],
  ] as const)("轮询到 %s（别处已处理）→ failed、换键", (status, message) => {
    const state = reduce(running(), { type: "POLLED", key: K1, run: makeRun({ status }), nextKey: K2 });
    expect(state).toMatchObject({ phase: "failed", key: K2, error: { code: "variation_run_state_conflict", message } });
  });

  it("过期键的轮询结果、非 running 时的轮询结果 → 忽略", () => {
    const state = running();
    expect(variationRunReducer(state, { type: "POLLED", key: K2, run: makeRun(), nextKey: K2 })).toBe(state);
    const review = reviewing();
    expect(variationRunReducer(review, { type: "POLLED", key: K1, run: makeRunningRun("failed"), nextKey: K2 })).toBe(review);
  });

  it(`POST 网络失败后连续 ${MAX_NULL_POLLS_AFTER_NETWORK_ERROR} 次 null 轮询 → failed「网络中断，请重试」，保留键（重试即幂等重放）`, () => {
    let state = reduce(running(), { type: "POST_NETWORK_ERROR", key: K1 });
    for (let index = 1; index < MAX_NULL_POLLS_AFTER_NETWORK_ERROR; index += 1) {
      state = reduce(state, nullPoll());
      expect(state).toMatchObject({ phase: "running", nullPolls: index });
    }
    state = reduce(state, nullPoll());
    expect(state).toMatchObject({
      phase: "failed",
      key: K1,
      error: { code: "network_interrupted", message: NETWORK_INTERRUPTED_MESSAGE },
    });
    expect(NETWORK_INTERRUPTED_MESSAGE).toBe("网络中断，请重试");
    // 重试：同一个键。
    expect(reduce(state, { type: "START" })).toMatchObject({ phase: "running", key: K1, postNetworkError: false, nullPolls: 0 });
  });

  it("只数 POST 网络失败之后的 null；中间看到运行就清零", () => {
    let state = running();
    for (let index = 0; index < 30; index += 1) state = reduce(state, nullPoll()); // POST 在途，不计数
    state = reduce(state, { type: "POST_NETWORK_ERROR", key: K1 });
    expect(state.nullPolls).toBe(0);
    for (let index = 0; index < 10; index += 1) state = reduce(state, nullPoll());
    state = reduce(state, { type: "POLLED", key: K1, run: makeRunningRun("generating"), nextKey: K2 });
    expect(state).toMatchObject({ nullPolls: 0, stage: "generating" });
    for (let index = 0; index < MAX_NULL_POLLS_AFTER_NETWORK_ERROR - 1; index += 1) state = reduce(state, nullPoll());
    expect(state.phase).toBe("running");
  });
});

describe("审阅与采用", () => {
  it("TOGGLE：取消勾选、再勾回来；顺序始终按候选顺序", () => {
    let state = reviewing(makeRun({ candidates: [makeCandidate(1), makeCandidate(2), makeCandidate(3)] }));
    state = reduce(state, { type: "TOGGLE", candidateId: "cand-1" });
    expect(state.selected).toEqual(["cand-2", "cand-3"]);
    state = reduce(state, { type: "TOGGLE", candidateId: "cand-1" });
    expect(state.selected).toEqual(["cand-1", "cand-2", "cand-3"]);
  });

  it("TOGGLE 不认识的 id / 不在 reviewing → 忽略", () => {
    const state = reviewing();
    expect(variationRunReducer(state, { type: "TOGGLE", candidateId: "nope" })).toBe(state);
    const run = running();
    expect(variationRunReducer(run, { type: "TOGGLE", candidateId: "cand-1" })).toBe(run);
  });

  it("ACCEPT：一个没选 → 忽略；否则 → accepting 并清掉上次的错误", () => {
    const none = reduce(reviewing(), { type: "TOGGLE", candidateId: "cand-1" }, { type: "TOGGLE", candidateId: "cand-2" });
    expect(variationRunReducer(none, { type: "ACCEPT" })).toBe(none);
    const failedOnce = reduce(reviewing(), { type: "ACCEPT" }, { type: "ACCEPT_FAILED", code: "source_changed", message: "原题变了" });
    expect(failedOnce).toMatchObject({ phase: "reviewing", error: { code: "source_changed", message: "原题变了" } });
    expect(reduce(failedOnce, { type: "ACCEPT" })).toMatchObject({ phase: "accepting", error: null });
  });

  it("ACCEPTED → done；ACCEPT_FAILED → 回到 reviewing、保留勾选", () => {
    const accepting = reduce(reviewing(), { type: "TOGGLE", candidateId: "cand-2" }, { type: "ACCEPT" });
    expect(reduce(accepting, { type: "ACCEPTED" }).phase).toBe("done");
    const back = reduce(accepting, { type: "ACCEPT_FAILED", code: "variation_run_state_conflict", message: "这批候选题已经入库" });
    expect(back).toMatchObject({ phase: "reviewing", selected: ["cand-1"] });
    // accepting 期间不能改勾选
    expect(variationRunReducer(accepting, { type: "TOGGLE", candidateId: "cand-1" })).toBe(accepting);
  });

  it("ACCEPTED / ACCEPT_FAILED 不在 accepting → 忽略", () => {
    const state = reviewing();
    expect(variationRunReducer(state, { type: "ACCEPTED" })).toBe(state);
    expect(variationRunReducer(state, { type: "ACCEPT_FAILED", code: "x", message: "y" })).toBe(state);
  });
});

describe("RESET", () => {
  it("editing / failed / reviewing / done → 回到初始（新键）", () => {
    const failed = reduce(running(), { type: "POST_FAILED", key: K1, code: "x", message: "y", nextKey: K2 });
    for (const state of [initialVariationRunState(K1), failed, reviewing(), reduce(reviewing(), { type: "ACCEPT" }, { type: "ACCEPTED" })]) {
      expect(reduce(state, { type: "RESET", nextKey: "fresh-key-xxxxxxxxxx" })).toEqual(initialVariationRunState("fresh-key-xxxxxxxxxx"));
    }
  });

  it("running / accepting 时忽略（不可中途关闭）", () => {
    const run = running();
    expect(variationRunReducer(run, { type: "RESET", nextKey: K2 })).toBe(run);
    const accepting = reduce(reviewing(), { type: "ACCEPT" });
    expect(variationRunReducer(accepting, { type: "RESET", nextKey: K2 })).toBe(accepting);
  });
});

describe("postErrorEvent：POST 失败的分类（只看 error.code / extra）", () => {
  it("非 ApiError（fetch 抛的 TypeError）→ POST_NETWORK_ERROR", () => {
    expect(postErrorEvent(new TypeError("Failed to fetch"), K1, K2)).toEqual({ type: "POST_NETWORK_ERROR", key: K1 });
  });

  it("没有 RFC7807 信封的 HTTP 错误（网关 502/504，code = http_error）→ 按网络错误处理，保留键", () => {
    expect(postErrorEvent(new ApiError("http_error", 504, "请求失败（HTTP 504）", {}), K1, K2)).toEqual({
      type: "POST_NETWORK_ERROR",
      key: K1,
    });
  });

  it("idempotency_conflict → POST_CONFLICT，status 取 extra.status，文案透传服务端", () => {
    const error = new ApiError("idempotency_conflict", 409, "同一批变式题正在生成，请稍候", { runId: "run-1", status: "generating" });
    expect(postErrorEvent(error, K1, K2)).toEqual({
      type: "POST_CONFLICT",
      key: K1,
      status: "generating",
      message: "同一批变式题正在生成，请稍候",
      nextKey: K2,
    });
  });

  it("其余 ApiError → POST_FAILED，文案经 describeBankError（按 code / extra.reason）", () => {
    const error = new ApiError("variation_source_ineligible", 409, "无关文案", { reason: "answer_missing" });
    expect(postErrorEvent(error, K1, K2)).toEqual({
      type: "POST_FAILED",
      key: K1,
      code: "variation_source_ineligible",
      message: "本题暂无答案，无法生成变式。可先通过答案补录补齐",
      nextKey: K2,
    });
  });
});

describe("newIdempotencyKey", () => {
  it("crypto.randomUUID()：36 位，满足后端正则", () => {
    const key = newIdempotencyKey();
    expect(key).toHaveLength(36);
    expect(key).toMatch(IDEMPOTENCY_KEY_PATTERN);
    expect(IDEMPOTENCY_KEY_PATTERN.source).toBe("^[A-Za-z0-9_-]{16,100}$");
    expect(newIdempotencyKey()).not.toBe(key);
  });

  it("非安全上下文没有 randomUUID 时退回 getRandomValues（32 位十六进制，同样满足正则）", () => {
    const { getRandomValues } = globalThis.crypto;
    vi.stubGlobal("crypto", { getRandomValues: getRandomValues.bind(globalThis.crypto) });
    const key = newIdempotencyKey();
    expect(key).toMatch(/^[0-9a-f]{32}$/);
    expect(key).toMatch(IDEMPOTENCY_KEY_PATTERN);
  });
});
