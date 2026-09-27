/**
 * `variationRunMachine` 纯 reducer 的全部分支（Task 16 brief 规则，照旧 `QuestionBank.tsx:414-451` 的换键策略）：
 * 409 进行中保留键继续轮询、其余失败换新键、网络错误保留键、轮询驱动阶段、POST 网络失败后 **30 s**（按时间，不按轮询次数）
 * 没看到运行 → 「网络中断，请重试」且保留键、`pendingReplay`；计时器停顿过（后台节流 / 冻结 / 休眠）之后到的第一下
 * 不下结论、重新给一个窗口；过期键 / 非运行态的事件一律忽略。
 */
import { afterEach, describe, expect, it, vi } from "vitest";

import { ApiError } from "@jianti/api-client";

import { makeCandidate, makeRun, makeRunningRun } from "./variationFixtures";
import {
  IDEMPOTENCY_KEY_PATTERN,
  NETWORK_FALLBACK_MS,
  NETWORK_TICK_MS,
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

function nullPoll(now = 0, key = K1): VariationRunEvent {
  return { type: "POLLED", key, run: null, nextKey: K2, now };
}

/** 按正常节奏（每 `NETWORK_TICK_MS`）从 `from` 到 `to`（含）派发 TICK。 */
function ticks(state: VariationRunState, from: number, to: number): VariationRunState {
  let next = state;
  for (let now = from; now <= to; now += NETWORK_TICK_MS) next = reduce(next, { type: "TICK", now });
  return next;
}

/** POST 在 `at` 时刻以网络错误结束。 */
function networkError(at = 1_000): VariationRunEvent {
  return { type: "POST_NETWORK_ERROR", key: K1, now: at };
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
      networkErrorAt: null,
      watchdogServicedAt: null,
      pendingReplay: false,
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
    const polled = reduce(running(), { type: "POLLED", key: K1, run: makeRun(), nextKey: K2, now: 0 }, { type: "TOGGLE", candidateId: "cand-1" });
    expect(variationRunReducer(polled, { type: "POST_OK", key: K1, run: makeRun() })).toBe(polled);
  });

  it.each(["generating", "validating", "reviewing"])("POST_CONFLICT status=%s（同键正在生成）→ 保持 running、保留键继续轮询", (status) => {
    const state = reduce(running(), { type: "POST_CONFLICT", key: K1, status, message: "同一批变式题正在生成，请稍候", nextKey: K2, now: 5_000 });
    expect(state).toMatchObject({ phase: "running", key: K1, error: null, networkErrorAt: 5_000 });
  });

  it.each(["failed", "cancelled", "complete", ""])("POST_CONFLICT status=%s → failed、换新键", (status) => {
    const state = reduce(running(), { type: "POST_CONFLICT", key: K1, status, message: "这批候选题已经放弃，请重新发起", nextKey: K2, now: 0 });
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
    const failed = reduce(running(), { type: "POLLED", key: K1, run: makeRunningRun("failed", { errorCode: "model_timeout" }), nextKey: K2, now: 0 });
    expect(failed.key).toBe(K2);
    const retried = reduce(failed, { type: "START" });
    expect(variationRunReducer(retried, { type: "POST_FAILED", key: K1, code: "x", message: "旧请求", nextKey: "k3-xxxxxxxxxxxxxxxx" })).toBe(retried);
  });

  it("POST_NETWORK_ERROR → 保持 running、保留键（轮询会拿到结果），记下失败时刻", () => {
    const state = reduce(running(), networkError(1_000));
    expect(state).toMatchObject({ phase: "running", key: K1, error: null, networkErrorAt: 1_000, pendingReplay: false });
  });

  it("POST_NETWORK_ERROR 之后轮询仍能驱动到 reviewing（同键缓存）", () => {
    const state = reduce(running(), networkError(), nullPoll(2_000), { type: "POLLED", key: K1, run: makeRun(), nextKey: K2, now: 3_000 });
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
      state = reduce(state, { type: "POLLED", key: K1, run: makeRunningRun(status), nextKey: K2, now: 0 });
      expect(state).toMatchObject({ phase: "running", stage: status, key: K1 });
    }
  });

  it("同一阶段重复轮询 → 同一个对象（不引起重渲染）", () => {
    const state = reduce(running(), { type: "POLLED", key: K1, run: makeRunningRun("generating"), nextKey: K2, now: 0 });
    expect(variationRunReducer(state, { type: "POLLED", key: K1, run: makeRunningRun("generating"), nextKey: K2, now: 0 })).toBe(state);
  });

  it("轮询到 awaiting_teacher → reviewing，候选全部预选", () => {
    const state = reduce(running(), { type: "POLLED", key: K1, run: makeRun(), nextKey: K2, now: 0 });
    expect(state).toMatchObject({ phase: "reviewing", stage: "awaiting_teacher", key: K1 });
    expect(state.selected).toEqual(["cand-1", "cand-2"]);
  });

  it("轮询到 failed → failed、换键；文案按 errorCode（僵尸扫描的 variation_run_interrupted）", () => {
    const run = makeRunningRun("failed", { errorCode: "variation_run_interrupted", error: "生成进程意外中断，请重新发起" });
    const state = reduce(running(), { type: "POLLED", key: K1, run, nextKey: K2, now: 0 });
    expect(state).toMatchObject({
      phase: "failed",
      key: K2,
      error: { code: "variation_run_interrupted", message: "生成进程意外中断，请重新发起" },
    });
  });

  it("轮询到 failed、errorCode 有固定文案（model_timeout）→ 用固定文案，不用服务端 error", () => {
    const run = makeRunningRun("failed", { errorCode: "model_timeout", error: "upstream timeout" });
    const state = reduce(running(), { type: "POLLED", key: K1, run, nextKey: K2, now: 0 });
    expect(state.error).toEqual({ code: "model_timeout", message: "模型响应超时，可在模型配置里调大超时后重试" });
  });

  it("轮询到 failed、没有 errorCode → 用服务端 error；连 error 都没有给通用文案", () => {
    const withError = reduce(running(), { type: "POLLED", key: K1, run: makeRunningRun("failed", { error: "模型返回为空" }), nextKey: K2, now: 0 });
    expect(withError.error).toEqual({ code: "variation_failed", message: "模型返回为空" });
    const bare = reduce(running(), { type: "POLLED", key: K1, run: makeRunningRun("failed"), nextKey: K2, now: 0 });
    expect(bare.error).toEqual({ code: "variation_failed", message: "变式题生成失败" });
  });

  it.each([
    ["complete", "这批候选题已经处理完成"],
    ["cancelled", "这批候选题已经放弃，请重新发起"],
  ] as const)("轮询到 %s（别处已处理）→ failed、换键", (status, message) => {
    const state = reduce(running(), { type: "POLLED", key: K1, run: makeRun({ status }), nextKey: K2, now: 0 });
    expect(state).toMatchObject({ phase: "failed", key: K2, error: { code: "variation_run_state_conflict", message } });
  });

  it("过期键的轮询结果、非 running 时的轮询结果 → 忽略", () => {
    const state = running();
    expect(variationRunReducer(state, { type: "POLLED", key: K2, run: makeRun(), nextKey: K2, now: 0 })).toBe(state);
    const review = reviewing();
    expect(variationRunReducer(review, { type: "POLLED", key: K1, run: makeRunningRun("failed"), nextKey: K2, now: 0 })).toBe(review);
  });

});

describe("网络中断：按时间判定", () => {
  it(`POST 网络失败后 ${NETWORK_FALLBACK_MS} ms 内没看到运行 → failed「网络中断，请重试」，保留键、pendingReplay`, () => {
    let state = reduce(running(), networkError(1_000));
    state = ticks(state, 2_000, 9_000);
    // 只有一次很慢的轮询（http.ts 的 GET 重试 ~7.5 s）：不按次数，按时间。
    state = reduce(state, nullPoll(9_500));
    state = ticks(state, 10_000, 30_000);
    expect(state).toMatchObject({ phase: "running", networkErrorAt: 1_000 });
    state = reduce(state, { type: "TICK", now: 1_000 + NETWORK_FALLBACK_MS });
    expect(state).toMatchObject({
      phase: "failed",
      key: K1,
      pendingReplay: true,
      networkErrorAt: null,
      error: { code: "network_interrupted", message: NETWORK_INTERRUPTED_MESSAGE },
    });
    expect(NETWORK_INTERRUPTED_MESSAGE).toBe("网络中断，请重试");
    expect(NETWORK_FALLBACK_MS).toBe(30_000);
    // 重试：同一个键；重新进入 running 后不再是 pendingReplay。
    expect(reduce(state, { type: "START" })).toMatchObject({ phase: "running", key: K1, networkErrorAt: null, pendingReplay: false });
  });

  it("满 30 s 的那次 null 轮询也会触发（不必等 TICK）", () => {
    const state = reduce(ticks(reduce(running(), networkError(1_000)), 2_000, 30_000), nullPoll(31_000));
    expect(state).toMatchObject({ phase: "failed", key: K1, pendingReplay: true });
  });

  it("离线时一次轮询都没有：只靠 TICK 也能在 30 s 后判定", () => {
    let state = reduce(running(), networkError(0));
    state = ticks(state, 1_000, 29_000);
    expect(state.phase).toBe("running");
    state = reduce(state, { type: "TICK", now: 30_000 });
    expect(state.phase).toBe("failed");
  });

  it("POST 还在途（没有网络错误）：TICK 与 null 轮询都不起作用（同一个对象）", () => {
    const state = running();
    expect(variationRunReducer(state, { type: "TICK", now: 10_000_000 })).toBe(state);
    expect(variationRunReducer(state, nullPoll(10_000_000))).toBe(state);
  });

  it("TICK 不在 running → 忽略", () => {
    const review = reviewing();
    expect(variationRunReducer(review, { type: "TICK", now: 10_000_000 })).toBe(review);
  });

  it("网络失败后看到运行还在跑 → 计时从那一刻重新算；之后再 30 s 没见到才判中断", () => {
    let state = ticks(reduce(running(), networkError(0)), 1_000, 19_000);
    state = reduce(state, { type: "POLLED", key: K1, run: makeRunningRun("generating"), nextKey: K2, now: 20_000 });
    expect(state).toMatchObject({ phase: "running", stage: "generating", networkErrorAt: 20_000 });
    state = ticks(state, 21_000, 49_000);
    expect(state.phase).toBe("running");
    state = reduce(state, { type: "TICK", now: 50_000 });
    expect(state).toMatchObject({ phase: "failed", key: K1, pendingReplay: true });
  });

  it("POST 网络失败之前的 null 轮询不计时", () => {
    let state = running();
    for (let now = 0; now < 60_000; now += 1_500) state = reduce(state, nullPoll(now));
    state = reduce(state, networkError(60_000));
    expect(state).toMatchObject({ phase: "running", networkErrorAt: 60_000 });
    state = reduce(state, nullPoll(61_500));
    expect(state.phase).toBe("running");
  });

  it("409 同键正在生成之后只剩轮询：30 s 没看到运行（轮询一直失败）→ 同样判网络中断、保留键", () => {
    let state = reduce(running(), { type: "POST_CONFLICT", key: K1, status: "generating", message: "同一批变式题正在生成，请稍候", nextKey: K2, now: 0 });
    state = reduce(state, { type: "POLLED", key: K1, run: makeRunningRun("generating"), nextKey: K2, now: 1_500 });
    expect(state.networkErrorAt).toBe(1_500);
    state = ticks(state, 2_000, 19_000);
    state = reduce(state, nullPoll(20_000));
    state = ticks(state, 20_000, 31_000);
    expect(state.phase).toBe("running");
    state = reduce(state, { type: "TICK", now: 32_000 });
    expect(state).toMatchObject({ phase: "failed", key: K1, pendingReplay: true, error: { code: "network_interrupted" } });
  });

  it("换了键的失败不是 pendingReplay（可以改参数重新生成）", () => {
    const failed = reduce(running(), { type: "POST_FAILED", key: K1, code: "quota_exceeded", message: "额度", nextKey: K2 });
    expect(failed.pendingReplay).toBe(false);
    const conflict = reduce(running(), { type: "POST_CONFLICT", key: K1, status: "failed", message: "上次失败", nextKey: K2, now: 0 });
    expect(conflict.pendingReplay).toBe(false);
  });
});

describe("网络中断：计时器停顿（后台节流 / 冻结 / 休眠）后不下结论", () => {
  /** POST 网络失败后，轮询每 1.5 s 看到一次进行中的运行、TICK 每 1 s 一次，一直到 15 s。 */
  function liveUntil15s(): VariationRunState {
    let state = reduce(running(), networkError(0));
    for (let now = 500; now <= 15_000; now += 500) {
      if (now % 1_500 === 0) state = reduce(state, { type: "POLLED", key: K1, run: makeRunningRun("generating"), nextKey: K2, now });
      if (now % NETWORK_TICK_MS === 0) state = reduce(state, { type: "TICK", now });
    }
    expect(state).toMatchObject({ phase: "running", networkErrorAt: 15_000 });
    return state;
  }

  it("停顿 60 s 后只来了一下 TICK → 仍是 running（重新给一个窗口）；随后的轮询看到 generating → 继续 running", () => {
    let state = reduce(liveUntil15s(), { type: "TICK", now: 75_000 });
    expect(state).toMatchObject({ phase: "running", networkErrorAt: 75_000, error: null });
    state = reduce(state, { type: "POLLED", key: K1, run: makeRunningRun("generating"), nextKey: K2, now: 75_300 });
    expect(state).toMatchObject({ phase: "running", stage: "generating", key: K1, networkErrorAt: 75_300 });
  });

  it("停顿之后网真的断了：再过 30 s 正常节奏的 TICK、一次成功轮询都没有 → 照样判网络中断", () => {
    let state = reduce(liveUntil15s(), { type: "TICK", now: 75_000 });
    state = ticks(state, 76_000, 104_000);
    expect(state.phase).toBe("running");
    state = reduce(state, { type: "TICK", now: 105_000 });
    expect(state).toMatchObject({ phase: "failed", key: K1, pendingReplay: true, error: { code: "network_interrupted" } });
  });

  it(`间隔正好 ${3 * NETWORK_TICK_MS} ms 仍算正常节奏（下结论）；多 1 ms 就算停顿（重新给窗口）`, () => {
    const beforeGap = ticks(reduce(running(), networkError(0)), 1_000, 27_000);
    expect(reduce(beforeGap, { type: "TICK", now: 30_000 }).phase).toBe("failed");
    expect(reduce(beforeGap, { type: "TICK", now: 30_001 })).toMatchObject({ phase: "running", networkErrorAt: 30_001 });
  });

  it("停顿后先到的是一次失败的轮询（null）→ 同样不下结论，重新给窗口", () => {
    const state = reduce(ticks(reduce(running(), networkError(0)), 1_000, 10_000), nullPoll(70_000));
    expect(state).toMatchObject({ phase: "running", networkErrorAt: 70_000 });
  });
});

describe("REPLAY_RESUMED（待重放时关闭前按键查一次，final-review-D M3）", () => {
  /** 到 pendingReplay 的最短路径：网络失败后按正常节奏 TICK 到 30 s。 */
  function pendingReplayState(): VariationRunState {
    const state = ticks(reduce(running(), networkError(0)), 1_000, 29_000);
    return reduce(state, { type: "TICK", now: 30_000 });
  }

  it("awaiting_teacher → 和轮询发现 awaiting_teacher 走同一个转换（toReviewing），键不变", () => {
    const failed = pendingReplayState();
    expect(failed).toMatchObject({ phase: "failed", key: K1, pendingReplay: true });
    const run = makeRun();
    const state = reduce(failed, { type: "REPLAY_RESUMED", key: failed.key, run, now: 99_999 });
    expect(state).toMatchObject({ phase: "reviewing", run, stage: "awaiting_teacher", key: K1, pendingReplay: false });
    expect(state.selected).toEqual(["cand-1", "cand-2"]);
  });

  it("仍在生成 → 回到 running，看门狗重新武装（不再是 pendingReplay，也不换键）", () => {
    const failed = pendingReplayState();
    const state = reduce(failed, { type: "REPLAY_RESUMED", key: failed.key, run: makeRunningRun("generating"), now: 99_999 });
    expect(state).toMatchObject({
      phase: "running",
      stage: "generating",
      key: K1,
      error: null,
      pendingReplay: false,
      networkErrorAt: 99_999,
      watchdogServicedAt: 99_999,
    });
  });

  it.each(["failed", "complete", "cancelled"] as const)(
    "%s（这个键已经没有可等的了）→ 原样返回，交给调用方按今天的样子关闭",
    (status) => {
      const failed = pendingReplayState();
      expect(variationRunReducer(failed, { type: "REPLAY_RESUMED", key: failed.key, run: makeRun({ status }), now: 0 })).toBe(
        failed,
      );
    },
  );

  it("键对不上 / 不是 pendingReplay 的 failed / 不在 failed 阶段 → 忽略（同一个对象）", () => {
    const failed = pendingReplayState();
    expect(variationRunReducer(failed, { type: "REPLAY_RESUMED", key: K2, run: makeRun(), now: 0 })).toBe(failed);

    const quotaFailed = reduce(running(), { type: "POST_FAILED", key: K1, code: "quota_exceeded", message: "额度用完", nextKey: K2 });
    expect(quotaFailed.pendingReplay).toBe(false);
    expect(
      variationRunReducer(quotaFailed, { type: "REPLAY_RESUMED", key: quotaFailed.key, run: makeRun(), now: 0 }),
    ).toBe(quotaFailed);

    const run = running();
    expect(variationRunReducer(run, { type: "REPLAY_RESUMED", key: run.key, run: makeRun(), now: 0 })).toBe(run);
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
    expect(postErrorEvent(new TypeError("Failed to fetch"), K1, K2, 1_234)).toEqual({ type: "POST_NETWORK_ERROR", key: K1, now: 1_234 });
  });

  it("没有 RFC7807 信封的 HTTP 错误（网关 502/504，code = http_error）→ 按网络错误处理，保留键", () => {
    expect(postErrorEvent(new ApiError("http_error", 504, "请求失败（HTTP 504）", {}), K1, K2, 5)).toEqual({
      type: "POST_NETWORK_ERROR",
      key: K1,
      now: 5,
    });
  });

  it("idempotency_conflict → POST_CONFLICT，status 取 extra.status，文案透传服务端", () => {
    const error = new ApiError("idempotency_conflict", 409, "同一批变式题正在生成，请稍候", { runId: "run-1", status: "generating" });
    expect(postErrorEvent(error, K1, K2, 0)).toEqual({
      type: "POST_CONFLICT",
      key: K1,
      status: "generating",
      message: "同一批变式题正在生成，请稍候",
      nextKey: K2,
      now: 0,
    });
  });

  it("其余 ApiError → POST_FAILED，文案经 describeBankError（按 code / extra.reason）", () => {
    const error = new ApiError("variation_source_ineligible", 409, "无关文案", { reason: "answer_missing" });
    expect(postErrorEvent(error, K1, K2, 0)).toEqual({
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
