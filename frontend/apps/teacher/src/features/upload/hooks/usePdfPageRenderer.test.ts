/**
 * 渲染循环的两个契约（docs/rebuild/10 §1.2/§2.3 第 5 步）：
 *
 * 1. 参数：scale 1.65、`toBlob(..., "image/jpeg", 0.9)`。
 * 2. **内存释放纪律**：canvas 的宽高必须在 `toBlob` 回调内部就被重置成 1×1，且早于
 *    下一页的 render 开始。这条测试会在"把 `canvas.width = 1` 挪到 `await` 之后"时失败
 *    （事件顺序会变成 cb:exit → release），把这条纪律钉死。
 */
import { describe, expect, it } from "vitest";

import {
  JPEG_QUALITY,
  RENDER_SCALE,
  renderPdfPages,
  type PdfDocumentLike,
  type PdfPageRenderTarget,
  type RenderCanvasLike,
} from "./usePdfPageRenderer";

/** 记录每一次宽高赋值、toBlob 调用与 render 开始的顺序——用来断言释放发生在回调内部。 */
class FakeCanvas implements RenderCanvasLike {
  readonly log: string[] = [];
  #w = 0;
  #h = 0;

  get width(): number {
    return this.#w;
  }
  set width(value: number) {
    this.#w = value;
    this.log.push(`width=${value}`);
  }
  get height(): number {
    return this.#h;
  }
  set height(value: number) {
    this.#h = value;
    this.log.push(`height=${value}`);
  }

  getContext(): CanvasRenderingContext2D {
    return {} as CanvasRenderingContext2D;
  }

  toBlob(callback: BlobCallback, type?: string, quality?: number): void {
    this.log.push(`toBlob:${type}:${quality}`);
    // 模拟浏览器异步编码：回调在微任务里触发，这样"释放挪到 await 之后"才可观测。
    queueMicrotask(() => {
      this.log.push("toBlob:cb:enter");
      callback(new Blob(["page"], { type: type ?? "image/jpeg" }));
      this.log.push("toBlob:cb:exit");
    });
  }
}

function fakeDocument(pageCount: number, canvas: FakeCanvas): PdfDocumentLike {
  return {
    numPages: pageCount,
    async getPage(pageNumber: number): Promise<PdfPageRenderTarget> {
      return {
        getViewport: ({ scale }) => ({ width: 100 * scale, height: 200 * scale }),
        render: () => {
          canvas.log.push(`render:start:${pageNumber}`);
          return { promise: Promise.resolve() };
        },
      };
    },
  };
}

describe("renderPdfPages 的渲染参数", () => {
  it("viewport 用 scale 1.65，toBlob 用 image/jpeg + quality 0.9", async () => {
    const canvas = new FakeCanvas();
    const scales: number[] = [];
    const doc: PdfDocumentLike = {
      numPages: 1,
      async getPage() {
        return {
          getViewport: ({ scale }) => {
            scales.push(scale);
            return { width: 165, height: 330 };
          },
          render: () => ({ promise: Promise.resolve() }),
        };
      },
    };

    const pages: { width: number; height: number }[] = [];
    await renderPdfPages({
      doc,
      onPage: (page) => {
        pages.push({ width: page.width, height: page.height });
      },
      createCanvas: () => canvas,
    });

    expect(scales).toEqual([RENDER_SCALE]);
    expect(canvas.log).toContain(`toBlob:image/jpeg:${JPEG_QUALITY}`);
    expect(pages).toEqual([{ width: 165, height: 330 }]);
  });
});

describe("memory 释放纪律", () => {
  it("canvas 在 toBlob 回调内、下一页 render 之前被重置为 1×1", async () => {
    const canvas = new FakeCanvas();
    const seen: { pageNumber: number; blob: boolean }[] = [];

    await renderPdfPages({
      doc: fakeDocument(3, canvas),
      onPage: async (page) => {
        seen.push({ pageNumber: page.pageNumber, blob: page.blob.size > 0 });
      },
      createCanvas: () => canvas,
    });

    const log = canvas.log;
    const cbEnter = log.indexOf("toBlob:cb:enter");
    const release = log.indexOf("width=1");
    const cbExit = log.indexOf("toBlob:cb:exit");
    const page2Render = log.indexOf("render:start:2", cbExit);

    // 释放确实发生，并且**夹在 toBlob 回调的进入与退出之间**——把 `canvas.width = 1`
    // 挪到 `await` 之后会让 release 落到 cbExit 之后，这里就失败。
    expect(release).toBeGreaterThan(cbEnter);
    expect(release).toBeLessThan(cbExit);
    // 并且早于下一页的 render 开始。
    expect(page2Render).toBeGreaterThan(cbExit);
    expect(release).toBeLessThan(page2Render);

    // 三页都交出去了（释放没有打断循环）。
    expect(seen).toEqual([
      { pageNumber: 1, blob: true },
      { pageNumber: 2, blob: true },
      { pageNumber: 3, blob: true },
    ]);
  });

  it("onPage 里抛错会让整次渲染 reject（由调用方按文件级失败处理）", async () => {
    const canvas = new FakeCanvas();
    await expect(
      renderPdfPages({
        doc: fakeDocument(2, canvas),
        onPage: () => {
          throw new Error("上传失败");
        },
        createCanvas: () => canvas,
      }),
    ).rejects.toThrow("上传失败");
    // 第一页的 canvas 已经被释放（不是攒到整份结束）。
    expect(canvas.log).toContain("width=1");
  });

  it("pageNumbers 只渲染指定的页", async () => {
    const canvas = new FakeCanvas();
    const rendered: number[] = [];
    await renderPdfPages({
      doc: fakeDocument(5, canvas),
      onPage: (page) => {
        rendered.push(page.pageNumber);
      },
      pageNumbers: [2, 4],
      createCanvas: () => canvas,
    });
    expect(rendered).toEqual([2, 4]);
  });
});

describe("导出的常量与纪律一致", () => {
  it("scale/quality 常量就是文档写死的两个值（改动会在参数用例里一并失败）", () => {
    expect(RENDER_SCALE).toBe(1.65);
    expect(JPEG_QUALITY).toBe(0.9);
  });
});
