/**
 * 浏览器端 pdf.js 页面渲染循环——docs/rebuild/10 §1.1/§1.2 与 §2.3 第 5 步。
 *
 * 渲染留在教师本机（服务端不解析不可信 PDF、不背光栅化成本），参数照搬旧实现：
 * scale **1.65**、`canvas.toBlob(cb, "image/jpeg", 0.9)`。
 *
 * ## 唯一不能打折扣的细节：释放 canvas 必须发生在 toBlob 的回调里
 *
 * 旧系统 `UploadWorkbench.tsx` 第 62-63 行：
 *
 * ```ts
 * canvas.width = 1; canvas.height = 1;   // 强制释放 GPU/堆内存
 * ```
 *
 * 不加这两行，连续渲染上百页会把浏览器内存打满。释放的时机不是"这一页处理完之后"，
 * 而是**在 toBlob 回调里、一拿到 blob 就执行**——`toBlob` 是异步的，回调触发前 canvas
 * 仍持有整页位图；把释放挪到 `await` 之后、或攒到最后批量做，等于没做（docs/rebuild/10
 * §2.3 原话："跳过或延后执行就等于没做"）。`canvasToJpegBlob()` 因此把释放写在回调内部、
 * `resolve` 之前，且本文件刻意**不提供**任何"批量清理"路径，避免后来者把这条纪律"优化"掉。
 *
 * 循环本身是**同一份 PDF 内严格串行**的（并发只发生在文件层面，见 docs/rebuild/10 §1.4）：
 * 复用同一个 canvas、逐页 `await`，任何时刻内存里只有一页位图 + 已经在往下游传的 blob。
 *
 * ## 为什么参数是结构化形状而不是 `PDFPageProxy`
 *
 * `@jianti/domain` 的 `pdf/` 子树同样只依赖 pdf.js 数据形状、不 import pdfjs-dist 本身；
 * 这里沿用同一手法——渲染循环只认"有 `getViewport`/`render`"这一最小形状，既让单测能用
 * 手写假对象驱动，也避免把 pdfjs-dist 拖进这个文件的测试模块图。**打开 PDF（
 * `getDocument`）与 worker 配置不在这里**，是 T12 上传编排的职责。
 */

import { useCallback, useEffect, useRef, useState } from "react";

/** 识题质量与体积的平衡点（docs/rebuild/10 §1.2，与后端 `fitz.Matrix(1.65, 1.65)` 对齐）。 */
export const RENDER_SCALE = 1.65;

/** JPEG 质量——旧实现 `canvas.toBlob(cb, "image/jpeg", 0.9)` 的原值。 */
export const JPEG_QUALITY = 0.9;

/** `PDFPageProxy.render()` 返回的 `RenderTask` 的最小形状。 */
export interface PdfRenderTaskLike {
  promise: Promise<void>;
}

/** `PDFPageProxy.getViewport()` 的最小形状。 */
export interface PdfViewportLike {
  width: number;
  height: number;
}

/** `PDFPageProxy` 的最小形状——渲染循环用到的全部成员。 */
export interface PdfPageRenderTarget {
  getViewport(params: { scale: number }): PdfViewportLike;
  render(params: { canvasContext: CanvasRenderingContext2D; viewport: unknown }): PdfRenderTaskLike;
}

/** `PDFDocumentProxy` 的最小形状。 */
export interface PdfDocumentLike {
  numPages: number;
  getPage(pageNumber: number): Promise<PdfPageRenderTarget>;
}

/** 渲染循环需要的 canvas 成员——真实实现是 `HTMLCanvasElement`。 */
export interface RenderCanvasLike {
  width: number;
  height: number;
  getContext(contextId: "2d"): CanvasRenderingContext2D | null;
  toBlob(callback: BlobCallback, type?: string, quality?: number): void;
}

/** 一页渲染的产物。`width`/`height` 是像素尺寸（`viewport` 取整后），与页图票据/确认请求
 * 声明的宽高同源——服务端会用 Pillow 解码后断言实际像素等于这两个值（docs/rebuild/10 §1.1）。 */
export interface RenderedPage {
  pageNumber: number;
  blob: Blob;
  width: number;
  height: number;
}

/** 每渲染完一页就被调用一次——调用方在这里发起这一页的上传，而不是等整份 PDF 渲染完
 * （否则一百页的 blob 全攒在内存里，前面那条释放纪律白做）。 */
export type PageSink = (page: RenderedPage) => void | Promise<void>;

export interface RenderPdfOptions {
  doc: PdfDocumentLike;
  onPage: PageSink;
  scale?: number;
  quality?: number;
  /** 只渲染指定页（默认全部）。答案卷补充导入（docs/rebuild/10 §2.6）会用到。 */
  pageNumbers?: readonly number[];
  /** 测试用注入点；生产环境缺省走 `document.createElement("canvas")`。 */
  createCanvas?: (width: number, height: number) => RenderCanvasLike;
}

function defaultCreateCanvas(width: number, height: number): RenderCanvasLike {
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  return canvas;
}

function defaultPageNumbers(doc: PdfDocumentLike): number[] {
  const pages: number[] = [];
  for (let pageNumber = 1; pageNumber <= doc.numPages; pageNumber += 1) pages.push(pageNumber);
  return pages;
}

/**
 * 把 canvas 编码成 JPEG blob，**在回调里立刻释放 canvas**——见文件头部的纪律说明。
 * 释放写在 `resolve` 之前：blob 一到手就不再需要 canvas 的像素了。
 */
function canvasToJpegBlob(canvas: RenderCanvasLike, quality: number): Promise<Blob> {
  return new Promise((resolve, reject) => {
    canvas.toBlob(
      (blob) => {
        // ⚠️ 这两行不能挪到 await 之后、不能被"批量清理"取代——上百页 PDF 会因此吃满内存。
        canvas.width = 1;
        canvas.height = 1;
        if (blob) resolve(blob);
        else reject(new Error("canvas.toBlob 返回 null：无法编码页图 JPEG"));
      },
      "image/jpeg",
      quality,
    );
  });
}

/**
 * 逐页渲染整份 PDF，每页通过 `onPage` 交给调用方——**同一文件内部严格串行**。返回的
 * promise 在所有页都渲染（且对应 `onPage` 都 resolve）之后才 resolve；任意一页失败即刻
 * 抛出，由调用方按文件级失败处理（T12 的 `runFilePipeline` 永不对整批 reject）。
 */
export async function renderPdfPages(options: RenderPdfOptions): Promise<void> {
  const {
    doc,
    onPage,
    scale = RENDER_SCALE,
    quality = JPEG_QUALITY,
    pageNumbers = defaultPageNumbers(doc),
    createCanvas = defaultCreateCanvas,
  } = options;

  // 复用同一个 canvas：任何时刻只有一页位图驻留。首帧尺寸由第一页设置。
  const canvas = createCanvas(1, 1);

  for (const pageNumber of pageNumbers) {
    const page = await doc.getPage(pageNumber);
    const viewport = page.getViewport({ scale });
    const width = Math.max(1, Math.round(viewport.width));
    const height = Math.max(1, Math.round(viewport.height));

    canvas.width = width;
    canvas.height = height;

    const context = canvas.getContext("2d");
    if (!context) throw new Error("无法获取 canvas 2D 上下文：不能渲染页图");

    await page.render({ canvasContext: context, viewport }).promise;

    // 回调内部已释放 canvas；blob 是这一页唯一留在内存里的产物。
    const blob = await canvasToJpegBlob(canvas, quality);
    await onPage({ pageNumber, blob, width, height });
  }
}

export interface PdfPageRenderer {
  /** 渲染整份 PDF；进度与错误状态由下面的 `isRendering`/`error` 反映。 */
  renderPages: (options: Omit<RenderPdfOptions, "createCanvas">) => Promise<void>;
  isRendering: boolean;
  error: Error | null;
}

/**
 * `renderPdfPages` 的薄 React 壳：只加"正在渲染/最近一次错误"两个状态，渲染数学与内存
 * 纪律全部留在上面的纯函数里（单测不需要 React/jsdomenv 就能覆盖）。卸载后不再 setState。
 */
export function usePdfPageRenderer(): PdfPageRenderer {
  const [isRendering, setIsRendering] = useState(false);
  const [error, setError] = useState<Error | null>(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const renderPages = useCallback(async (options: Omit<RenderPdfOptions, "createCanvas">) => {
    setIsRendering(true);
    setError(null);
    try {
      await renderPdfPages(options);
    } catch (cause) {
      const err = cause instanceof Error ? cause : new Error(String(cause));
      if (mountedRef.current) setError(err);
      throw err;
    } finally {
      if (mountedRef.current) setIsRendering(false);
    }
  }, []);

  return { renderPages, isRendering, error };
}
