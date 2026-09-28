// 学生端作答草稿自动保存（docs/rebuild/13 §4.5）：脏了才存、每 10 秒一次、失焦/离页用
// `flush()` 立即存、保存失败保留脏标记等下个周期重试；`flush()` 自己的最后一次保存失败时 reject，
// 交卷前 `await flush()` 失败就不许交（终审 C-I3）。计时器由调用方注入
// （`setTimer`/`clearTimer`），本模块不直接引用 `setTimeout`/`window`，方便用假计时器测试、
// 也符合 `@jianti/domain` 零 DOM 依赖的边界。

export interface AutosaveScheduler {
  /** 内容变了，标记为脏；脏了才会真正触发保存。 */
  markDirty(): void;
  /**
   * 立即保存一次（用于失焦/离开页面/交卷前），取消掉任何待触发的定时保存。
   *
   * 它自己执行的最后那次保存失败时 **reject**（带出 `save` 抛出的原始错误）；脏标记保留，下个周期照常
   * 自动重试。调用方在 reject 时**不得提交**（交卷）——否则服务端判的是上一版草稿，最后的修改永久丢失
   * （终审 C-I3）。等到的那次进行中保存失败、但 flush 紧接着自己重存成功，仍然 resolve。
   * 没有脏内容、或已 `dispose()` 时直接 resolve。
   */
  flush(): Promise<void>;
  /** 停止调度，之后 `markDirty` 不再产生任何保存。 */
  dispose(): void;
}

export interface CreateAutosaveSchedulerOptions {
  /** 两次自动保存之间的间隔（毫秒）。 */
  intervalMs: number;
  /** 真正执行保存的回调；抛出/拒绝视为失败。 */
  save: () => Promise<void>;
  /** 注入的计时器启动函数（如 `window.setTimeout`）。 */
  setTimer: (fn: () => void, ms: number) => unknown;
  /** 注入的计时器取消函数（如 `window.clearTimeout`）。 */
  clearTimer: (handle: unknown) => void;
}

type SaveOutcome = { ok: true } | { ok: false; error: unknown };

export function createAutosaveScheduler(opts: CreateAutosaveSchedulerOptions): AutosaveScheduler {
  const { intervalMs, save, setTimer, clearTimer } = opts;

  let dirty = false;
  let saving = false;
  let disposed = false;
  let timerHandle: unknown = null;
  // 正在进行中的那次 `save()`（含它的错误处理，不含 `performSave` 自己的 finally 调度）；
  // `flush()` 撞上进行中的保存时等它，而不是撇下它直接开始第二次保存。
  let inFlight: Promise<SaveOutcome> | null = null;

  function clearScheduled(): void {
    if (timerHandle !== null) {
      clearTimer(timerHandle);
      timerHandle = null;
    }
  }

  function scheduleIfNeeded(): void {
    if (disposed || saving || timerHandle !== null || !dirty) return;
    timerHandle = setTimer(handleTick, intervalMs);
  }

  function handleTick(): void {
    timerHandle = null;
    if (disposed || !dirty) return;
    void performSave();
  }

  /**
   * 存一次。**永不 reject**：定时触发时（`void performSave()`）失败只是等下个周期，不能变成未处理的
   * rejection；结果以返回值告诉 `flush()`——成功 `{ ok: true }`，失败 `{ ok: false, error }`。
   */
  async function performSave(): Promise<SaveOutcome> {
    if (disposed) return { ok: true };
    saving = true;
    dirty = false;
    const attempt = (async (): Promise<SaveOutcome> => {
      try {
        await save();
        return { ok: true };
      } catch (error) {
        // 保存失败：保留脏标记，等下一个周期（由下面的 finally 里的 scheduleIfNeeded）重试。
        dirty = true;
        return { ok: false, error };
      }
    })();
    inFlight = attempt;
    try {
      return await attempt;
    } finally {
      saving = false;
      if (inFlight === attempt) inFlight = null;
      if (!disposed) scheduleIfNeeded();
    }
  }

  return {
    markDirty() {
      if (disposed) return;
      dirty = true;
      scheduleIfNeeded();
    },
    async flush() {
      if (disposed) return;
      clearScheduled();
      if (saving && inFlight) {
        // 等正在进行中的那次保存结束——不撇下它、也不让新变的内容白白多等一个整周期。
        await inFlight;
        if (disposed) return;
        // 上面等待期间，performSave 的 finally 可能已经因为仍然脏而重新排了一次定时器；
        // flush 要立即处理，不留给定时器。
        clearScheduled();
      }
      if (!dirty) return;
      const outcome = await performSave();
      if (!outcome.ok) throw outcome.error;
    },
    dispose() {
      disposed = true;
      clearScheduled();
    },
  };
}
