import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createAutosaveScheduler } from "./autosave";

const INTERVAL_MS = 10_000;

/** 注入用的计时器：包着 Node 全局 `setTimeout`/`clearTimeout`，配合 `vi.useFakeTimers()` 精确推进。 */
const timers = {
  setTimer: (fn: () => void, ms: number) => setTimeout(fn, ms),
  clearTimer: (handle: unknown) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

/** 可以从测试里手动 resolve/reject 的受控 Promise，用来模拟"保存正在进行中"。 */
function createDeferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

describe("createAutosaveScheduler", () => {
  it("不脏不存：从未 markDirty 就不会触发 save", async () => {
    const save = vi.fn().mockResolvedValue(undefined);
    createAutosaveScheduler({ intervalMs: INTERVAL_MS, save, ...timers });

    await vi.advanceTimersByTimeAsync(INTERVAL_MS * 3);

    expect(save).not.toHaveBeenCalled();
  });

  it("markDirty 后 10 秒存一次", async () => {
    const save = vi.fn().mockResolvedValue(undefined);
    const scheduler = createAutosaveScheduler({ intervalMs: INTERVAL_MS, save, ...timers });

    scheduler.markDirty();
    expect(save).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(INTERVAL_MS - 1);
    expect(save).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1);
    expect(save).toHaveBeenCalledTimes(1);
  });

  it("存的过程中再变脏 → 存完立刻再排一次（下个整周期后再存一次）", async () => {
    const first = createDeferred<void>();
    const save = vi.fn().mockImplementationOnce(() => first.promise).mockResolvedValueOnce(undefined);
    const scheduler = createAutosaveScheduler({ intervalMs: INTERVAL_MS, save, ...timers });

    scheduler.markDirty();
    await vi.advanceTimersByTimeAsync(INTERVAL_MS);
    expect(save).toHaveBeenCalledTimes(1);

    // 保存仍未完成时又变脏一次。
    scheduler.markDirty();
    await vi.advanceTimersByTimeAsync(0);
    expect(save).toHaveBeenCalledTimes(1); // 保存中不会立刻再存

    first.resolve();
    await vi.advanceTimersByTimeAsync(0); // 让 performSave 的 finally 跑完、排上新的一次

    await vi.advanceTimersByTimeAsync(INTERVAL_MS);
    expect(save).toHaveBeenCalledTimes(2);
  });

  it("save 失败后下个周期重试，且保留脏标记", async () => {
    const save = vi.fn().mockRejectedValueOnce(new Error("network down")).mockResolvedValueOnce(undefined);
    const scheduler = createAutosaveScheduler({ intervalMs: INTERVAL_MS, save, ...timers });

    scheduler.markDirty();
    await vi.advanceTimersByTimeAsync(INTERVAL_MS);
    expect(save).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(INTERVAL_MS);
    expect(save).toHaveBeenCalledTimes(2);
  });

  it("flush() 立即存，不用等定时器", async () => {
    const save = vi.fn().mockResolvedValue(undefined);
    const scheduler = createAutosaveScheduler({ intervalMs: INTERVAL_MS, save, ...timers });

    scheduler.markDirty();
    await scheduler.flush();

    expect(save).toHaveBeenCalledTimes(1);

    // flush 之后已经不脏，原本排的定时器也被取消，继续推进不会重复保存。
    await vi.advanceTimersByTimeAsync(INTERVAL_MS * 2);
    expect(save).toHaveBeenCalledTimes(1);
  });

  it("flush() 在没有脏内容时不触发 save", async () => {
    const save = vi.fn().mockResolvedValue(undefined);
    const scheduler = createAutosaveScheduler({ intervalMs: INTERVAL_MS, save, ...timers });

    await scheduler.flush();

    expect(save).not.toHaveBeenCalled();
  });

  it("dispose() 后不再存", async () => {
    const save = vi.fn().mockResolvedValue(undefined);
    const scheduler = createAutosaveScheduler({ intervalMs: INTERVAL_MS, save, ...timers });

    scheduler.markDirty();
    scheduler.dispose();

    await vi.advanceTimersByTimeAsync(INTERVAL_MS * 2);
    expect(save).not.toHaveBeenCalled();
  });
});
