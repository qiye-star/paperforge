/**
 * 页面框选的拖拽机制 —— docs/plan/10 §3.3、docs/rebuild/10 §2.3。
 *
 * 旧 `components/ReviewWorkspace.tsx` 的 `dragRef` + `moveDrag` 拆成这个 hook，保留两处**必须
 * 保持为 ref** 的东西（§3.3 逐条给了理由）：
 *
 * 1. **起点快照**（`snapshotRef`）——按下时的 `clientX/clientY` 与**冻结**的初始框。旧代码若拿
 *    reducer 里持续更新的当前框去算增量，每帧都会在上一帧的结果上再叠加一次，"方向会算错"。
 *    所以增量永远相对同一个起点算，reducer 里的 `drag.box` 只是**已提交结果**。
 * 2. **rAF 合并器**（`coalescerRef`）——`moveDrag` 同步算出裁剪后的框，但把 **dispatch 本身**
 *    交给 `requestAnimationFrame`：最新的框存进 ref，每帧至多排一个回调。高轮询率鼠标/触控板
 *    的 `pointermove` 频率可能超过 60Hz，这才是把 `PATCH_BOX` 频率钉在刷新率以内、与输入事件
 *    频率无关的机制（§3.3 风险 2）。
 *
 * 裁剪/移动/缩放的数学**不在这里**——全部委托给 `@jianti/domain` 的 `review/boxMath`，与数值
 * 微调框（step 0.1）共用同一条路径，从根上消除"拖拽结果和手动输入对不上"那一类 bug（§3.3 末段）。
 *
 * **点击死区**（10e 验收前的回归修复）：指针离按下点不到 `DRAG_THRESHOLD_PX` 之前一帧都不派发。点一下选中的题框
 * （焦点停在框上好按 Enter 通过）在真浏览器里常带一次零位移或亚像素的 `pointermove`；而 `applyMove` 会把越出页边的
 * 自动框钳回页内——没有死区时这一下就把整题翻成 manual，下一次通过时把从没拖过的框 `PUT` 上去（真卷上跨页的英语
 * 第 21 题就是这样被冻成 manual 的）。越过死区之后仍从按下点算增量，框跟手、不跳。
 *
 * 10e：拖的是答案区（`kind: "answer"`）时派发 `PATCH_ANSWER_BOX`（带题目与页码的显式目标），与数字输入同一个 action；
 * 题框与题图照旧派发 `PATCH_BOX`。
 *
 * 导出的纯件（`computeDragBox`、`createRafCoalescer`）是给测试用的：它们不碰 React、不碰 DOM。
 */

import { useCallback, useEffect, useRef, type Dispatch, type RefObject } from "react";
import type { PointerEvent as ReactPointerEvent } from "react";

import { applyMove, applyResize, pixelDeltaToPercent, type Box, type RectSize } from "@jianti/domain";

import type { BBox, ReviewAction } from "./reviewMachine";

/** 拖拽的两种手势：整体平移 / 右下角缩放。 */
export type DragMode = "move" | "resize";

/**
 * 指针离按下点至少这么远（屏幕像素）才算开始拖——之内的移动一律当成「点击」，不派发任何框变更。
 * 3px 与常见系统的拖拽阈值同量级：够吃掉点按时的手抖与亚像素抖动，又小到察觉不出「拖不动」。
 */
export const DRAG_THRESHOLD_PX = 3;

/**
 * 一次拖拽要改哪个框 —— `BoxOverlay` 在 `onPointerDown` 时把它交给 `beginDrag`。
 * `targetId` 对 region / answer 是它的 id（reducer 按 `pageNumber` 定位，id 只用于审计），
 * 对 asset 是资产 id（reducer 按 id 匹配）。
 */
export interface DragTarget {
  kind: "region" | "asset" | "answer";
  questionId: string;
  targetId: string;
  pageNumber: number;
  bbox: BBox;
}

/** `moveDrag` 算增量要的起点快照 —— 存在 ref 里，不进 reducer。 */
export interface DragSnapshot {
  mode: DragMode;
  startX: number;
  startY: number;
  box: Box;
}

/**
 * 指针 → 百分比框：**纯函数**。像素增量除以当前（已含 zoom 的）元素 rect 得到百分比增量
 * （`pixelDeltaToPercent`），再按手势套 `applyMove`/`applyResize` 钳边界（`boxMath` 的规则，
 * 不在这里重新推导）。
 *
 * rect 必须传**当前缩放后**的实际 rect——页面容器用 `style={{ width: zoom + "%" }}`，rect 已经
 * 隐含 zoom：同一段像素位移在放大后的页面上换算出的百分比更小，这正是百分比坐标与缩放无关的
 * 原因（测试用两组不同 rect 尺寸钉住）。
 */
export function computeDragBox(
  snapshot: DragSnapshot,
  pointer: { clientX: number; clientY: number },
  rect: RectSize,
): Box {
  const { dx, dy } = pixelDeltaToPercent(
    pointer.clientX - snapshot.startX,
    pointer.clientY - snapshot.startY,
    rect,
  );
  return snapshot.mode === "move"
    ? applyMove(snapshot.box, dx, dy)
    : applyResize(snapshot.box, dx, dy);
}

/** rAF 的最小适配面 —— 测试注入一个手动队列就能逐帧推进。 */
export interface RafLike {
  request(callback: () => void): number;
  cancel(handle: number): void;
}

/**
 * 默认 rAF 适配器——**每次调用时读 `globalThis`**，所以测试里 `vi.stubGlobal("requestAnimationFrame", …)`
 * 之后立刻生效（若在 hook 创建时就把函数取出来，stub 就晚了）。
 */
const liveRaf: RafLike = {
  request(callback) {
    if (typeof globalThis.requestAnimationFrame === "function") {
      return globalThis.requestAnimationFrame(callback);
    }
    // 非浏览器环境（纯 Node 测试）退化成定时器——返回值统一成 number 以免 @types/node 的
    // `Timeout` 泄漏进来。
    return globalThis.setTimeout(callback, 16) as unknown as number;
  },
  cancel(handle) {
    if (typeof globalThis.cancelAnimationFrame === "function") {
      globalThis.cancelAnimationFrame(handle);
    } else {
      globalThis.clearTimeout(handle as unknown as ReturnType<typeof globalThis.setTimeout>);
    }
  },
};

export interface RafCoalescer<T> {
  /** 记下最新值；若本帧还没排回调就排一个，否则什么都不做（合并掉）。 */
  schedule(value: T): void;
  /** 同步发出尚未发出的最新值（用于 `END_DRAG` 前落定最后一帧）。 */
  flush(): void;
  /** 丢弃待发值并取消回调（卸载/中断）。 */
  cancel(): void;
}

/**
 * 把同一帧内的 N 次 `schedule` 合并成至多一次 `emit`，且发出的是**最后一次**的值。
 * 与 React 无关——测试直接喂一个同步 stub 或手动队列即可。
 */
export function createRafCoalescer<T>(
  emit: (value: T) => void,
  raf: RafLike = liveRaf,
): RafCoalescer<T> {
  let pending: T | undefined;
  let hasPending = false;
  let handle: number | null = null;

  const run = () => {
    handle = null;
    if (!hasPending) return;
    const value = pending as T;
    pending = undefined;
    hasPending = false;
    emit(value);
  };

  return {
    schedule(value) {
      pending = value;
      hasPending = true;
      if (handle === null) handle = raf.request(run);
    },
    flush() {
      if (handle !== null) {
        raf.cancel(handle);
        handle = null;
      }
      run();
    },
    cancel() {
      if (handle !== null) {
        raf.cancel(handle);
        handle = null;
      }
      pending = undefined;
      hasPending = false;
    },
  };
}

interface ActiveDrag extends DragSnapshot {
  pageNumber: number;
  kind: DragTarget["kind"];
  questionId: string;
  /** 指针是否已经越过死区（越过之后才开始派发）。 */
  moved: boolean;
}

/** 合并器里排着的一帧：算好的框 + 它属于哪个目标（答案区要带显式目标派发）。 */
interface PendingFrame {
  box: Box;
  kind: DragTarget["kind"];
  questionId: string;
  pageNumber: number;
}

/** 一帧 → action：答案区走 `PATCH_ANSWER_BOX`（显式目标），题框 / 题图走 `PATCH_BOX`（目标由拖拽态决定）。 */
function frameAction(frame: PendingFrame): ReviewAction {
  return frame.kind === "answer"
    ? { type: "PATCH_ANSWER_BOX", questionId: frame.questionId, pageNumber: frame.pageNumber, box: frame.box }
    : { type: "PATCH_BOX", box: frame.box };
}

export interface UseDragBoxOptions {
  dispatch: Dispatch<ReviewAction>;
  /** 逐页 DOM 节点注册表——从它取 rect，也是 `setPointerCapture` 的目标（与旧实现一致）。 */
  pageRefs: RefObject<Map<number, HTMLElement>>;
}

export interface UseDragBoxResult {
  beginDrag: (event: ReactPointerEvent, target: DragTarget, mode: DragMode) => void;
  moveDrag: (event: ReactPointerEvent) => void;
  endDrag: () => void;
}

/**
 * 指针拖拽的生命周期。`PATCH_BOX` 的 dispatch 频率因此与指针轮询率无关（见文件头 §3.3）。
 */
export function useDragBox({ dispatch, pageRefs }: UseDragBoxOptions): UseDragBoxResult {
  const snapshotRef = useRef<ActiveDrag | null>(null);

  // dispatch 在 useReducer 下本来就稳定，但仍过一次 ref——这样测试传入每次新建的包装 dispatch
  // （需要记录 action 的那种）也不会让 rAF 回调拿到过期闭包。
  const dispatchRef = useRef(dispatch);
  useEffect(() => {
    dispatchRef.current = dispatch;
  }, [dispatch]);

  const coalescerRef = useRef<RafCoalescer<PendingFrame> | null>(null);
  if (coalescerRef.current === null) {
    coalescerRef.current = createRafCoalescer<PendingFrame>((frame) => {
      dispatchRef.current(frameAction(frame));
    });
  }

  // 卸载时丢掉待发帧并取消回调——不能让卸载后的 rAF 回调再 dispatch 一次 PATCH_BOX。
  useEffect(() => {
    const coalescer = coalescerRef.current;
    return () => coalescer?.cancel();
  }, []);

  const beginDrag = useCallback(
    (event: ReactPointerEvent, target: DragTarget, mode: DragMode) => {
      event.preventDefault();
      event.stopPropagation();
      snapshotRef.current = {
        mode,
        startX: event.clientX,
        startY: event.clientY,
        box: { ...target.bbox },
        pageNumber: target.pageNumber,
        kind: target.kind,
        questionId: target.questionId,
        moved: false,
      };
      const element = pageRefs.current?.get(target.pageNumber);
      // happy-dom 等非浏览器环境没有指针捕获——真浏览器里这是"拖出元素边界仍能继续拖"的关键。
      if (element && typeof element.setPointerCapture === "function") {
        element.setPointerCapture(event.pointerId);
      }
      dispatchRef.current({
        type: "START_DRAG",
        drag: {
          mode,
          questionId: target.questionId,
          targetKind: target.kind,
          targetId: target.targetId,
          pageNumber: target.pageNumber,
          box: { ...target.bbox },
        },
      });
    },
    [pageRefs],
  );

  const moveDrag = useCallback(
    (event: ReactPointerEvent) => {
      const snapshot = snapshotRef.current;
      if (!snapshot) return;
      // 死区：还没离开按下点 `DRAG_THRESHOLD_PX` 之前是「点击」，一帧都不派发（见文件头）。越过一次就一直算拖。
      if (!snapshot.moved) {
        const distance = Math.hypot(event.clientX - snapshot.startX, event.clientY - snapshot.startY);
        if (distance < DRAG_THRESHOLD_PX) return;
        snapshot.moved = true;
      }
      const rect = pageRefs.current?.get(snapshot.pageNumber)?.getBoundingClientRect();
      if (!rect) return;
      // 同步算出裁剪后的框（本帧拖拽的即时反馈不依赖 dispatch 时机），但 dispatch 走 rAF 合并。
      coalescerRef.current?.schedule({
        box: computeDragBox(snapshot, event, rect),
        kind: snapshot.kind,
        questionId: snapshot.questionId,
        pageNumber: snapshot.pageNumber,
      });
    },
    [pageRefs],
  );

  const endDrag = useCallback(() => {
    if (!snapshotRef.current) return;
    snapshotRef.current = null;
    // 先把最后一帧落定（flush 会同步 emit），再收起拖拽态——否则最后一次 pointermove
    // 的位移会随取消的回调一起丢掉。
    coalescerRef.current?.flush();
    dispatchRef.current({ type: "END_DRAG" });
  }, []);

  return { beginDrag, moveDrag, endDrag };
}
