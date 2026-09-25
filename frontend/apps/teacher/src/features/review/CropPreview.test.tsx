// @vitest-environment happy-dom
/**
 * `CropPreview` 的两 effect 修复（docs/plan/10 §3.4、docs/rebuild/10 §2.4）。
 *
 * 三条行为只有"真的渲染 + 重渲染"才能观察到：
 *
 * 1. **解码只依赖 `imageUrl`**——`bbox` 变了不重新 `new Image()`。
 * 2. **`bbox` 变化只排一次 rAF 重绘**（不重新解码）。rAF 用手动队列 stub，断言"排了帧"而不是
 *    "立刻画了"。
 * 3. **URL 中途切换 / 卸载后的过期 `onload` 绝不绘制**（`cancelled` 路径）。
 *
 * `new Image()` 与 canvas 2d 上下文都用假体替换：happy-dom 没有真实解码器，而我们关心的正是
 * "解码发生了几次""drawImage 被调了几次"，不是像素。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";

import { CropPreview } from "./CropPreview";
import type { BBox } from "./reviewMachine";

/** 受控假图：`onload` 由测试手动触发，`src` 记录加载的是哪张。 */
class FakeImage {
  static instances: FakeImage[] = [];
  onload: (() => void) | null = null;
  naturalWidth = 700;
  naturalHeight = 1000;
  src = "";
  constructor() {
    FakeImage.instances.push(this);
  }
  fireLoad() {
    this.onload?.();
  }
}

const drawImage = vi.fn();
const fakeContext = { drawImage } as unknown as CanvasRenderingContext2D;

const BOX_A: BBox = { x: 10, y: 20, width: 30, height: 40 };
const BOX_B: BBox = { x: 50, y: 60, width: 20, height: 25 };

let container: HTMLDivElement;
let root: Root;
let originalGetContext: typeof HTMLCanvasElement.prototype.getContext;
let frameCallbacks: Array<() => void>;

function flushFrames() {
  const current = frameCallbacks;
  frameCallbacks = [];
  for (const callback of current) callback();
}

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  FakeImage.instances = [];
  drawImage.mockClear();
  vi.stubGlobal("Image", FakeImage);
  frameCallbacks = [];
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
    frameCallbacks.push(() => callback(0));
    return frameCallbacks.length;
  });
  vi.stubGlobal("cancelAnimationFrame", (handle: number) => {
    frameCallbacks[handle - 1] = () => {};
  });

  originalGetContext = HTMLCanvasElement.prototype.getContext;
  HTMLCanvasElement.prototype.getContext = (() => fakeContext) as never;

  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => {
    root.unmount();
  });
  HTMLCanvasElement.prototype.getContext = originalGetContext;
  container.remove();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

function renderPreview(bbox: BBox, imageUrl: string) {
  return act(async () => {
    root.render(createElement(CropPreview, { bbox, imageUrl }));
  });
}

describe("CropPreview", () => {
  it("图片只在 URL 变化时解码一次", async () => {
    await renderPreview(BOX_A, "https://minio.local/p1.jpg");
    expect(FakeImage.instances).toHaveLength(1);

    // 同一个 URL、新 bbox：解码次数不变（这正是旧 bug 的修复点）。
    await renderPreview(BOX_B, "https://minio.local/p1.jpg");
    expect(FakeImage.instances).toHaveLength(1);

    await renderPreview(BOX_B, "https://minio.local/p2.jpg");
    expect(FakeImage.instances).toHaveLength(2);
  });

  it("bbox 变化排一次 rAF 重绘，不重新解码", async () => {
    await renderPreview(BOX_A, "https://minio.local/p1.jpg");
    FakeImage.instances[0]!.fireLoad();
    expect(drawImage).toHaveBeenCalledTimes(1); // onload 直接画第一帧

    await renderPreview(BOX_B, "https://minio.local/p1.jpg");
    // 还没推帧 → 没有新绘制；而且没有新解码。
    expect(drawImage).toHaveBeenCalledTimes(1);
    expect(FakeImage.instances).toHaveLength(1);

    await act(async () => {
      flushFrames();
    });
    expect(drawImage).toHaveBeenCalledTimes(2);
    // 新的一帧用的是新 bbox 推出的裁剪源坐标：700 * 50% = 350。
    const lastCall = drawImage.mock.calls.at(-1)!;
    expect(lastCall[1]).toBeCloseTo(350, 5);
    expect(lastCall[2]).toBeCloseTo(1000 * 0.6, 5);
    expect(FakeImage.instances).toHaveLength(1);
  });

  it("URL 中途切换：过期图片的 onload 不绘制，只有新图片的 onload 绘制", async () => {
    await renderPreview(BOX_A, "https://minio.local/old.jpg");
    // 先抓住旧图的 onload 闭包——cleanup 会把 `image.onload` 置空，晚点直接调用它测不到
    // `cancelled` 标志，只能测到"onload 被清空"这个更弱的性质。
    const staleOnload = FakeImage.instances[0]!.onload!;

    await renderPreview(BOX_A, "https://minio.local/new.jpg");
    const newImage = FakeImage.instances[1]!;
    expect(FakeImage.instances).toHaveLength(2);

    // 旧图的 onload 迟到——cancelled 标志必须把它丢掉。
    await act(async () => {
      staleOnload();
    });
    expect(drawImage).not.toHaveBeenCalled();

    await act(async () => {
      newImage.fireLoad();
    });
    expect(drawImage).toHaveBeenCalledTimes(1);
    // 第一帧的源宽度：700 * 30% = 210。
    expect(drawImage.mock.calls[0]![3]).toBeCloseTo(210, 5);
  });

  it("卸载后迟到的 onload 不绘制（旧实现遗漏的 abort）", async () => {
    await renderPreview(BOX_A, "https://minio.local/p1.jpg");
    const lateOnload = FakeImage.instances[0]!.onload!;

    await act(async () => {
      root.unmount();
    });
    await act(async () => {
      lateOnload();
    });
    expect(drawImage).not.toHaveBeenCalled();

    // 换一个干净容器重建 root，让 afterEach 的 unmount 有对象可卸。
    container.remove();
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });
});
