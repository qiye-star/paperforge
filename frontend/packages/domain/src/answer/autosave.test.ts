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

  it("保存中 markDirty → flush → 等到第二次保存完成才 resolve", async () => {
    const firstSave = createDeferred<void>();
    const secondSave = createDeferred<void>();
    const save = vi.fn().mockImplementationOnce(() => firstSave.promise).mockImplementationOnce(() => secondSave.promise);
    const scheduler = createAutosaveScheduler({ intervalMs: INTERVAL_MS, save, ...timers });

    scheduler.markDirty();
    await vi.advanceTimersByTimeAsync(INTERVAL_MS);
    expect(save).toHaveBeenCalledTimes(1); // 第一次保存已经发起，还没完成

    scheduler.markDirty(); // 保存进行中又变脏

    let flushResolved = false;
    const flushPromise = scheduler.flush().then(() => {
      flushResolved = true;
    });

    // flush 应该在等第一次保存，不会撇下它直接开始第二次。
    await vi.advanceTimersByTimeAsync(0);
    expect(save).toHaveBeenCalledTimes(1);
    expect(flushResolved).toBe(false);

    firstSave.resolve();
    await vi.advanceTimersByTimeAsync(0); // 让第一次保存的完成传播

    // 第一次保存一结束，flush 立刻发起第二次——不必等一个整周期。
    expect(save).toHaveBeenCalledTimes(2);
    expect(flushResolved).toBe(false); // 第二次还没完成，flush 不该提前 resolve

    secondSave.resolve();
    await flushPromise;

    expect(flushResolved).toBe(true);
    expect(save).toHaveBeenCalledTimes(2);

    // flush 完成后不再脏、也没有残留的定时器，继续推进不会再存。
    await vi.advanceTimersByTimeAsync(INTERVAL_MS * 2);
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

  it("dispose() 后 flush() 不会保存", async () => {
    const save = vi.fn().mockResolvedValue(undefined);
    const scheduler = createAutosaveScheduler({ intervalMs: INTERVAL_MS, save, ...timers });

    scheduler.markDirty();
    scheduler.dispose();
    await scheduler.flush();

    expect(save).not.toHaveBeenCalled();
  });

  it("dispose() 后 markDirty() 不会再排出保存", async () => {
    const save = vi.fn().mockResolvedValue(undefined);
    const scheduler = createAutosaveScheduler({ intervalMs: INTERVAL_MS, save, ...timers });

    scheduler.dispose();
    scheduler.markDirty();

    await vi.advanceTimersByTimeAsync(INTERVAL_MS * 2);
    expect(save).not.toHaveBeenCalled();
  });
  // ── flush() 在最终那次保存失败时 reject（终审 C-I3）────────────────────────
  // 典型用法 `await scheduler.flush(); await submit();`——最后一次保存失败还照样交卷，
  // 服务端判的是上一版草稿，学生最后改的内容永久丢失（交过卷就不能再写）。

  it("save 失败时 flush() reject（原样带出错误），脏标记保留，下个周期照常重试", async () => {
    const failure = new Error("网络中断");
    const save = vi.fn().mockRejectedValueOnce(failure).mockResolvedValueOnce(undefined);
    const scheduler = createAutosaveScheduler({ intervalMs: INTERVAL_MS, save, ...timers });

    scheduler.markDirty();
    await expect(scheduler.flush()).rejects.toBe(failure);
    expect(save).toHaveBeenCalledTimes(1);

    // 仍然是脏的：下一个周期自动重试并成功。
    await vi.advanceTimersByTimeAsync(INTERVAL_MS);
    expect(save).toHaveBeenCalledTimes(2);
    // 成功之后不再脏，flush 直接 resolve、不再存。
    await expect(scheduler.flush()).resolves.toBeUndefined();
    expect(save).toHaveBeenCalledTimes(2);
  });

  it("flush() 等到的进行中保存失败、紧接着它自己的那次保存成功 → resolve", async () => {
    const first = createDeferred<void>();
    const save = vi.fn().mockImplementationOnce(() => first.promise).mockResolvedValueOnce(undefined);
    const scheduler = createAutosaveScheduler({ intervalMs: INTERVAL_MS, save, ...timers });

    scheduler.markDirty();
    await vi.advanceTimersByTimeAsync(INTERVAL_MS);
    expect(save).toHaveBeenCalledTimes(1);

    const flushPromise = scheduler.flush();
    first.reject(new Error("第一次失败"));
    await expect(flushPromise).resolves.toBeUndefined();
    expect(save).toHaveBeenCalledTimes(2);
  });

  it("flush() 等到的进行中保存失败、它自己的重试也失败 → reject", async () => {
    const first = createDeferred<void>();
    const second = new Error("还是失败");
    const save = vi.fn().mockImplementationOnce(() => first.promise).mockRejectedValueOnce(second);
    const scheduler = createAutosaveScheduler({ intervalMs: INTERVAL_MS, save, ...timers });

    scheduler.markDirty();
    await vi.advanceTimersByTimeAsync(INTERVAL_MS);
    const flushPromise = scheduler.flush();
    first.reject(new Error("第一次失败"));
    await expect(flushPromise).rejects.toBe(second);
    expect(save).toHaveBeenCalledTimes(2);
  });

  it("定时触发的保存失败不会产生未处理的 rejection（只有 flush 的调用方收到错误）", async () => {
    const save = vi.fn().mockRejectedValueOnce(new Error("周期保存失败")).mockResolvedValueOnce(undefined);
    const scheduler = createAutosaveScheduler({ intervalMs: INTERVAL_MS, save, ...timers });

    scheduler.markDirty();
    await vi.advanceTimersByTimeAsync(INTERVAL_MS);
    await vi.advanceTimersByTimeAsync(INTERVAL_MS);
    expect(save).toHaveBeenCalledTimes(2);
    await expect(scheduler.flush()).resolves.toBeUndefined();
  });
});
