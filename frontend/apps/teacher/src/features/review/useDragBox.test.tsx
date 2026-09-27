// @vitest-environment happy-dom
/**
 * `useDragBox` 的三层契约（docs/plan/10 §3.3 的风险 2）：
 *
 * 1. **纯转换**（`computeDragBox`）——指针位移在**不同缩放**（不同 rect 尺寸）下换算出的百分比
 *    正确，且钳制复用 `boxMath` 的边界（移动 `x∈[0,100-w]`、缩放 `w∈[3,100-x]`）。
 * 2. **rAF 合并器**（`createRafCoalescer`）——同一帧内 N 次 `schedule` 至多一次 `emit`，且发出
 *    最后一次的值；`flush` 同步落定；`cancel` 丢弃。
 * 3. **hook 层**——真渲染里，一帧内的 N 次 `pointermove` 至多 dispatch 一次 `PATCH_BOX`，且
 *    dispatch 的是最后一次算出的框；`beginDrag` 触发指针捕获。
 *
 * rAF 用**手动队列** stub（不是"立即执行"）：立即执行的 stub 会把合并效果掩盖掉，测不出
 * "至多一次"。逐帧推进由 `runFrames()` 显式控制。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, createElement, type RefObject } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { PointerEvent as ReactPointerEvent } from "react";

import { applyMove, applyResize, MIN_BOX_SIZE_PERCENT } from "@jianti/domain";

import {
  computeDragBox,
  createRafCoalescer,
  useDragBox,
  type DragSnapshot,
  type DragTarget,
  type RafLike,
  type UseDragBoxResult,
} from "./useDragBox";
import type { ReviewAction } from "./reviewMachine";

// ---------------------------------------------------------------------------
// 纯转换：缩放不变性与钳制
// ---------------------------------------------------------------------------

describe("computeDragBox（指针 → 百分比）", () => {
  const snapshot: DragSnapshot = {
    mode: "move",
    startX: 0,
    startY: 0,
    box: { x: 10, y: 20, width: 30, height: 40 },
  };

  it("同一像素位移在放大 2 倍（rect 宽 2 倍）的页面上换算出的一半百分比", () => {
    // 小页面（等比例缩小，等价于更小的 zoom）
    const small = computeDragBox(snapshot, { clientX: 40, clientY: 20 }, { width: 400, height: 500 });
    // 大页面（rect 已经是 zoom 后的实际尺寸）
    const large = computeDragBox(snapshot, { clientX: 40, clientY: 20 }, { width: 800, height: 1000 });
    // 40px / 400 = 10%；40px / 800 = 5%。
    expect(small.x).toBeCloseTo(20, 5);
    expect(large.x).toBeCloseTo(15, 5);
    expect(large.y).toBeCloseTo(22, 5); // 20px / 1000 * 100 = 2
    expect(small.y).toBeCloseTo(24, 5); // 20px / 500 * 100 = 4
  });

  it("移动：把框拖出右/下边界时钳到 100-w / 100-h（不越出页面）", () => {
    const moved = computeDragBox(snapshot, { clientX: 10_000, clientY: 10_000 }, { width: 400, height: 500 });
    expect(moved).toEqual({ x: 100 - 30, y: 100 - 40, width: 30, height: 40 });
    // 与 boxMath 直接算的结果逐字段一致——钳制规则没有在 hook 里重推。
    expect(moved).toEqual(applyMove(snapshot.box, (10_000 / 400) * 100, (10_000 / 500) * 100));
  });

  it("缩放：把宽高拖成负数时钳到最小边长 3，左上角不动", () => {
    const resized = computeDragBox(
      { ...snapshot, mode: "resize" },
      { clientX: -10_000, clientY: -10_000 },
      { width: 400, height: 500 },
    );
    expect(resized).toEqual(applyResize(snapshot.box, -(10_000 / 400) * 100, -(10_000 / 500) * 100));
    expect(resized.width).toBe(MIN_BOX_SIZE_PERCENT);
    expect(resized.height).toBe(MIN_BOX_SIZE_PERCENT);
    expect(resized.x).toBe(10);
    expect(resized.y).toBe(20);
  });

  it("矩形尚未布局（宽高为 0）时返回原框，不让 NaN 污染状态", () => {
    const unchanged = computeDragBox(snapshot, { clientX: 500, clientY: 500 }, { width: 0, height: 0 });
    expect(unchanged).toEqual(snapshot.box);
  });
});

// ---------------------------------------------------------------------------
// rAF 合并器
// ---------------------------------------------------------------------------

/** 手动队列 rAF：回调攒着，`runFrames()` 才逐帧推。 */
function manualRaf() {
  let nextId = 0;
  let queue: Array<{ id: number; callback: () => void }> = [];
  const raf: RafLike = {
    request(callback) {
      const id = ++nextId;
      queue.push({ id, callback });
      return id;
    },
    cancel(handle) {
      queue = queue.filter((entry) => entry.id !== handle);
    },
  };
  return {
    raf,
    pending: () => queue.length,
    runFrames() {
      const current = queue;
      queue = [];
      for (const entry of current) entry.callback();
    },
  };
}

describe("createRafCoalescer", () => {
  it("同一帧内 N 次 schedule 只 emit 一次，且是最后一次的值", () => {
    const { raf, runFrames } = manualRaf();
    const emit = vi.fn();
    const coalescer = createRafCoalescer<number>(emit, raf);

    coalescer.schedule(1);
    coalescer.schedule(2);
    coalescer.schedule(3);
    expect(emit).not.toHaveBeenCalled(); // 帧还没到

    runFrames();
    expect(emit).toHaveBeenCalledTimes(1);
    expect(emit).toHaveBeenCalledWith(3);
  });

  it("一帧 emit 之后新的 schedule 会再排一帧，不会被前一次吞掉", () => {
    const { raf, runFrames, pending } = manualRaf();
    const emit = vi.fn();
    const coalescer = createRafCoalescer<number>(emit, raf);

    coalescer.schedule(1);
    runFrames();
    coalescer.schedule(2);
    expect(pending()).toBe(1);
    runFrames();
    expect(emit.mock.calls.map((call) => call[0])).toEqual([1, 2]);
  });

  it("flush 同步发出尚未发出的最新值（不再等帧）", () => {
    const { raf, pending } = manualRaf();
    const emit = vi.fn();
    const coalescer = createRafCoalescer<number>(emit, raf);

    coalescer.schedule(7);
    coalescer.flush();
    expect(emit).toHaveBeenCalledWith(7);
    expect(pending()).toBe(0); // 排队的回调被取消
  });

  it("没有待发值时 flush 不 emit", () => {
    const { raf } = manualRaf();
    const emit = vi.fn();
    const coalescer = createRafCoalescer<number>(emit, raf);
    coalescer.flush();
    expect(emit).not.toHaveBeenCalled();
  });

  it("cancel 丢弃待发值并取消回调", () => {
    const { raf, runFrames, pending } = manualRaf();
    const emit = vi.fn();
    const coalescer = createRafCoalescer<number>(emit, raf);

    coalescer.schedule(9);
    coalescer.cancel();
    expect(pending()).toBe(0);
    runFrames();
    expect(emit).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// hook 层：真渲染 + 一帧一次 dispatch
// ---------------------------------------------------------------------------

const TARGET: DragTarget = {
  kind: "region",
  questionId: "q-1",
  targetId: "r-1",
  pageNumber: 1,
  bbox: { x: 10, y: 20, width: 30, height: 40 },
};

function pointer(x: number, y: number, pointerId = 1): ReactPointerEvent {
  return {
    clientX: x,
    clientY: y,
    pointerId,
    preventDefault: vi.fn(),
    stopPropagation: vi.fn(),
  } as unknown as ReactPointerEvent;
}

let container: HTMLDivElement;
let root: Root;
let recorded: ReviewAction[];
let frameStub: ReturnType<typeof manualRaf>;
let pageElement: HTMLDivElement;
let pageRefs: RefObject<Map<number, HTMLElement>>;
let dragApi: UseDragBoxResult;

function Harness({ refs }: { refs: RefObject<Map<number, HTMLElement>> }) {
  const api = useDragBox({
    dispatch: (action) => {
      recorded.push(action);
    },
    pageRefs: refs,
  });
  dragApi = api;
  return null;
}

/** `useDragBox` 只需要一个持久的 ref 对象——这里在测试里自己造一个空 Map。 */
function makePageRefs(): RefObject<Map<number, HTMLElement>> {
  return { current: new Map<number, HTMLElement>() };
}

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  recorded = [];
  frameStub = manualRaf();
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) =>
    frameStub.raf.request(() => callback(0)),
  );
  vi.stubGlobal("cancelAnimationFrame", (handle: number) => frameStub.raf.cancel(handle));

  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);

  pageElement = document.createElement("div");
  pageElement.getBoundingClientRect = () =>
    ({ width: 800, height: 1000, top: 0, left: 0, bottom: 1000, right: 800, x: 0, y: 0 }) as DOMRect;
  pageElement.setPointerCapture = vi.fn();
  pageRefs = makePageRefs();
  pageRefs.current.set(1, pageElement);
});

afterEach(async () => {
  await act(async () => {
    root.unmount();
  });
  container.remove();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

async function renderHarness() {
  await act(async () => {
    root.render(createElement(Harness, { refs: pageRefs }));
  });
}

describe("useDragBox 的 hook 层", () => {
  it("一帧内 5 次 pointermove 至多 dispatch 一次 PATCH_BOX，且是最后一次算出的框", async () => {
    await renderHarness();

    await act(async () => {
      dragApi.beginDrag(pointer(100, 100), TARGET, "move");
    });
    expect(recorded.filter((action) => action.type === "START_DRAG")).toHaveLength(1);
    expect(pageElement.setPointerCapture).toHaveBeenCalledWith(1);

    await act(async () => {
      for (let step = 1; step <= 5; step += 1) {
        dragApi.moveDrag(pointer(100 + step, 100));
      }
    });

    // 帧还没推——一个 PATCH_BOX 都还没有（合并器把 5 次压在待发槽里）。
    expect(recorded.filter((action) => action.type === "PATCH_BOX")).toHaveLength(0);

    await act(async () => {
      frameStub.runFrames();
    });

    const patches = recorded.filter((action) => action.type === "PATCH_BOX");
    expect(patches).toHaveLength(1);
    // 最新的一次（step=5）：+5px / 800 * 100 = +0.625%。
    expect(patches[0]).toEqual({
      type: "PATCH_BOX",
      box: { x: 10 + (5 / 800) * 100, y: 20, width: 30, height: 40 },
    });
  });

  it("跨两帧：每帧各一次 dispatch，总量等于帧数而不是事件数", async () => {
    await renderHarness();
    await act(async () => {
      dragApi.beginDrag(pointer(0, 0), TARGET, "move");
    });

    await act(async () => {
      dragApi.moveDrag(pointer(8, 0));
      dragApi.moveDrag(pointer(16, 0));
      dragApi.moveDrag(pointer(24, 0));
    });
    await act(async () => {
      frameStub.runFrames();
    });
    await act(async () => {
      dragApi.moveDrag(pointer(32, 0));
      dragApi.moveDrag(pointer(40, 0));
    });
    await act(async () => {
      frameStub.runFrames();
    });

    expect(recorded.filter((action) => action.type === "PATCH_BOX")).toHaveLength(2);
  });

  it("endDrag 先落定最后一帧再收起拖拽（最后一次位移不丢）", async () => {
    await renderHarness();
    await act(async () => {
      dragApi.beginDrag(pointer(0, 0), TARGET, "move");
    });
    await act(async () => {
      dragApi.moveDrag(pointer(80, 0));
    });

    await act(async () => {
      dragApi.endDrag();
    });

    const types = recorded.map((action) => action.type);
    const patchIndex = types.indexOf("PATCH_BOX");
    const endIndex = types.indexOf("END_DRAG");
    expect(patchIndex).toBeGreaterThanOrEqual(0);
    expect(endIndex).toBeGreaterThan(patchIndex); // PATCH 在 END 之前
    expect(recorded[patchIndex]).toEqual({
      type: "PATCH_BOX",
      box: { x: 10 + (80 / 800) * 100, y: 20, width: 30, height: 40 },
    });
  });

  it("没有拖拽快照时 endDrag 是空操作（点击不产生多余 dispatch）", async () => {
    await renderHarness();
    await act(async () => {
      dragApi.endDrag();
    });
    expect(recorded).toHaveLength(0);
  });
});

describe("useDragBox · 10e", () => {
  it("点击死区：离按下点不到 3px 的移动一帧都不派发；越过之后从按下点算增量（不跳）", async () => {
    await renderHarness();
    await act(async () => {
      dragApi.beginDrag(pointer(100, 100), TARGET, "move");
    });
    await act(async () => {
      dragApi.moveDrag(pointer(101, 101)); // √2 px：点按时的手抖
      dragApi.moveDrag(pointer(102, 100)); // 2 px
    });
    await act(async () => {
      frameStub.runFrames();
    });
    await act(async () => {
      dragApi.endDrag();
    });
    expect(recorded.map((action) => action.type)).toEqual(["START_DRAG", "END_DRAG"]);

    recorded = [];
    await act(async () => {
      dragApi.beginDrag(pointer(100, 100), TARGET, "move");
    });
    await act(async () => {
      dragApi.moveDrag(pointer(104, 100));
    });
    await act(async () => {
      frameStub.runFrames();
    });
    expect(recorded.filter((action) => action.type === "PATCH_BOX")).toEqual([
      { type: "PATCH_BOX", box: { x: 10 + (4 / 800) * 100, y: 20, width: 30, height: 40 } },
    ]);
    // 越过一次死区之后，回到死区之内的位置也照常派发（已经是拖拽了）。
    await act(async () => {
      dragApi.moveDrag(pointer(101, 100));
    });
    await act(async () => {
      frameStub.runFrames();
    });
    expect(recorded.filter((action) => action.type === "PATCH_BOX")).toHaveLength(2);
  });

  it("拖答案区派发 PATCH_ANSWER_BOX（显式题目与页码），与数字输入同一个 action", async () => {
    await renderHarness();
    const answerTarget: DragTarget = { ...TARGET, kind: "answer", targetId: "answer:q-1:1" };
    await act(async () => {
      dragApi.beginDrag(pointer(0, 0), answerTarget, "resize");
    });
    expect(recorded[0]).toMatchObject({ type: "START_DRAG", drag: { targetKind: "answer", mode: "resize" } });
    await act(async () => {
      dragApi.moveDrag(pointer(0, 50));
    });
    await act(async () => {
      dragApi.endDrag();
    });
    expect(recorded.filter((action) => action.type === "PATCH_ANSWER_BOX")).toEqual([
      {
        type: "PATCH_ANSWER_BOX",
        questionId: "q-1",
        pageNumber: 1,
        box: { x: 10, y: 20, width: 30, height: 45 },
      },
    ]);
    expect(recorded.some((action) => action.type === "PATCH_BOX")).toBe(false);
  });
});
