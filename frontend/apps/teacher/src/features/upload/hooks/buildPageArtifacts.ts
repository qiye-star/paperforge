/**
 * 单页路径 A 产物——docs/rebuild/10 §1.3 第 4 步 / §2.3 第 5 步，08b §三/§四。
 *
 * 这一层**不发明任何解析逻辑**，只把 pdf.js 的一页拆成三类东西，然后交给 `@jianti/domain`
 * 里已经过黄金夹具验证的纯函数：
 *
 * | 产物 | 来源 | 落点 |
 * |---|---|---|
 * | 文字层 `{"text": …}` | `page.getTextContent()` → `readingOrder.reconstructReadingOrderDetailed` | `pages.text_layer`（线上格式见后端 `service.py::_flatten_text_layer`） |
 * | 图片候选 `{"hints": […]}` | `page.getOperatorList()` → `extractImages` → `groupOptions` | `pages.image_hypotheses`（`service.py::_flatten_image_hypotheses`） |
 * | XObject 位图（sha256 + 扩展名 + 精确坐标） | `extractImages` 的 CTM 坐标 + `page.objs` 的位图 | 直传 MinIO，key 模板 `documents/{id}/xobjects/{sha256}.{ext}`（`uploadTicket.ts::xobjectKey`） |
 *
 * 输出形状与 `frontend/packages/domain/scripts/run-path-a.ts`（Node 端基准脚本）逐字段对齐：
 * 那个脚本产出的是供 `backend/scripts/bench_08b.py` 直接写库的同形状 JSON，这里换成浏览器侧
 * 的真实渲染 + 真实位图。**每一页的阅读顺序行（`lines`）与页文本（`text`）原样带出去**，
 * 给文档级装配器（`buildTextParseResult.ts`）算页间绝对偏移与 `LineSpan[]` 用——那是
 * `parseQuestions` / `associateImages` 唯一需要跨页视野的地方。
 *
 * ## 坐标系
 *
 * `extractImages` 的输出 `box` 已经是 0-100 百分比、原点左上（08b §4.2，与后端
 * `ParsedImage` 的硬约束一致）；本模块**不做任何坐标换算**，也不允许把 PDF 原生 pt 坐标
 * 泄漏出去。
 *
 * ## 关于 `page.objs` —— 本阶段标记的 spike
 *
 * pdf.js 把解码后的 XObject 位图放在 `page.objs` 里，由 `getOperatorList()` 的异步 `obj`
 * 消息回填（`pdf.mjs` 的 `pageProxy.objs.resolve(id, imageData)`）。两个必须防的坑：
 *
 * 1. **`PDFObjects.get(id)` 在对象尚未解析时是抛异常，不是返回 undefined**
 *    （`throw new Error("Requesting object that isn't resolved yet …")`）。`@jianti/domain`
 *    的 `PageObjectStore` 接口写的是 `get(id): ResolvedBitmap | undefined`，直接传
 *    `page.objs` 进去会在浏览器里炸——因此这里一律经过 `safeObjectStore()` 包一层。
 * 2. 时机：`getOperatorList()` 之后位图通常已经回填，但不能假定；`readBitmap()` 先看
 *    `objs.has(id)`，没有就返回 `null`，让这一张图退化成"只有几何信息、没有位图"，
 *    **绝不伪造坐标或伪造位图**（08b §4.2 的态度）。
 *
 * 拿不到位图时 `XobjectArtifact.encoded` 为 `null`：几何（`box`/`nativeWidth`/`nativeHeight`）
 * 仍完整（它只来自 operator list），下游可以改成走渲染裁剪回退（08b §一/§4.3）。
 */

import {
  extractImages,
  groupOptions,
  reconstructReadingOrderDetailed,
  type ExtractedImage,
  type OperatorList,
  type OptionCandidate,
  type PageObjectStore,
  type PercentBox,
  type PositionedLine,
  type TextItemLike,
} from "@jianti/domain";

import { sha256Hex } from "../lib/checksum";
import { extensionForContentType, type ImageContentType } from "../lib/uploadTicket";

// ── pdf.js 对象的最小形状（不 import pdfjs-dist，理由同 @jianti/domain 的 pdf/ 子树）──

/** `page.getTextContent()` 的返回值形状。 */
export interface PdfTextContentLike {
  items: readonly unknown[];
}

/** `page.getOperatorList()` 的返回值形状——与 `@jianti/domain` 的 `OperatorList` 同形。 */
export interface PdfOperatorListLike {
  fnArray: readonly number[];
  argsArray: readonly (readonly unknown[])[];
}

/** pdf.js `ImageKind` 的取值，与 pdfjs-dist 常量表一致（不 import 它）。 */
const IMAGE_KIND_GRAYSCALE_1BPP = 1;
const IMAGE_KIND_RGB_24BPP = 2;
const IMAGE_KIND_RGBA_32BPP = 3;

/** `page.objs` 里一张解码位图的最小形状。`bitmap` 是浏览器路径下的 `ImageBitmap`；
 * `data`/`kind` 是非 bitmap 路径下的原始像素（RGBA/RGB，见 08b §4.2）。 */
export interface PdfBitmapLike {
  width: number;
  height: number;
  kind?: number;
  data?: ArrayLike<number>;
  bitmap?: CanvasImageSource | null;
}

/** `page.objs`（`PDFObjects`）的最小形状——`get` 可能抛异常，`has` 可能不存在（测试假对象）。 */
export interface PdfObjectStoreLike {
  get(id: string): unknown;
  has?(id: string): boolean;
}

/** `PDFPageProxy` 在路径 A 提取里用到的全部成员。 */
export interface PdfPageLike {
  /** PDF 页面 box：`[x0, y0, x1, y1]`，pt。与 `run-path-a.ts` 一样取后两项当宽高。 */
  view: readonly number[];
  getTextContent(): Promise<PdfTextContentLike>;
  getOperatorList(): Promise<PdfOperatorListLike>;
  objs: PdfObjectStoreLike;
}

// ── 产物形状 ────────────────────────────────────────────────

/** 编码好的 XObject 位图——与 `uploadTicket.uploadXobjectImage()` 的入参同形。 */
export interface EncodedXobject {
  blob: Blob;
  sha256: string;
  size: number;
  contentType: ImageContentType;
  extension: string;
}

/** 一页里的一张图片：几何信息（永远有）+ 编码位图（拿不到时为 null）。 */
export interface XobjectArtifact {
  imageId: string;
  pageNumber: number;
  box: PercentBox;
  nativeWidth: number | null;
  nativeHeight: number | null;
  encoded: EncodedXobject | null;
}

export interface PageArtifacts {
  pageNumber: number;
  /** 页面尺寸（pt）——`page.view` 的后两项，与渲染视口无关。 */
  width: number;
  height: number;
  /** 线上格式 `pages.text_layer`：`{"text": "这一页阅读顺序重建后的纯文本"}`。 */
  textLayer: { text: string };
  /** 线上格式 `pages.image_hypotheses`：`{"hints": [自然语言描述…]}`。 */
  imageHypotheses: { hints: string[] };
  /** 本页全部图片（供 `uploadXobjectImage` 直传 + `associateImages` 归属）。 */
  images: XobjectArtifact[];
  /** 阅读顺序重建出来的行（页内相对偏移）——文档级装配器换算成绝对偏移用。 */
  lines: readonly PositionedLine[];
  /** 本页阅读顺序纯文本——与 `textLayer.text` 同一个值，单独带出方便装配器少解一层壳。 */
  text: string;
}

/** 位图编码器——注入点：生产走 canvas，测试可给一个返回固定 blob 的假实现。 */
export type BitmapEncoder = (bitmap: PdfBitmapLike) => Promise<EncodedXobject>;

// ── pdf.js 形状适配 ─────────────────────────────────────────

function pageDimensions(page: PdfPageLike): { width: number; height: number } {
  const [, , width = 0, height = 0] = page.view;
  return { width, height };
}

/**
 * 把 `getTextContent().items` 收敛成 `readingOrder.ts` 要的 `TextItemLike[]`。
 * 只保留带 `str` 的文本项、要求 `transform` 是长度 6 的数字数组——比 `run-path-a.ts`
 * 的直接断言多一层校验，因为浏览器里 `TextItem` 与 `TextMarkedContent` 混在同一个
 * `items` 数组里，后者没有 `str`。
 */
function toTextItems(items: readonly unknown[]): TextItemLike[] {
  const result: TextItemLike[] = [];
  for (const item of items) {
    if (typeof item !== "object" || item === null || !("str" in item)) continue;
    const raw = item as { str: unknown; transform: unknown; width?: unknown; height?: unknown };
    if (typeof raw.str !== "string" || !isTransform(raw.transform)) continue;
    result.push({
      str: raw.str,
      transform: raw.transform,
      width: typeof raw.width === "number" ? raw.width : 0,
      height: typeof raw.height === "number" ? raw.height : 0,
    });
  }
  return result;
}

function isTransform(value: unknown): value is TextItemLike["transform"] {
  return (
    Array.isArray(value) && value.length === 6 && value.every((v) => typeof v === "number")
  );
}

function isBitmapLike(value: unknown): value is PdfBitmapLike {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as { width?: unknown }).width === "number" &&
    typeof (value as { height?: unknown }).height === "number"
  );
}

/**
 * 把 pdf.js 的 `PDFObjects` 包成 `@jianti/domain` 的 `PageObjectStore`。
 * 必须包这一层：真 pdf.js 的 `get()` 在对象未解析时**抛异常**，而接口约定是返回
 * `undefined`（见文件头部 spike 说明）。
 */
function safeObjectStore(objs: PdfObjectStoreLike): PageObjectStore {
  return {
    get: (id: string) => {
      try {
        const value = objs.get(id);
        return isBitmapLike(value) ? value : undefined;
      } catch {
        return undefined;
      }
    },
  };
}

/** 读一张位图；未解析（`has` 为 false）或形状不对时返回 null。 */
function readBitmap(objs: PdfObjectStoreLike, imageId: string): PdfBitmapLike | null {
  try {
    if (typeof objs.has === "function" && !objs.has(imageId)) return null;
    const value = objs.get(imageId);
    return isBitmapLike(value) ? value : null;
  } catch {
    return null;
  }
}

/**
 * 图片候选分组的人类可读摘要——逐字复刻 `run-path-a.ts::describeGroup`，因为
 * `pages.image_hypotheses.hints` 最终会作为文本提示喂给视觉模型
 * （`service.py::_flatten_image_hypotheses` → `build_user_text(image_hypotheses=…)`），
 * 两个入口产出的提示必须一致。
 */
function describeOptionGroup(pageNumber: number, imageIds: readonly string[]): string {
  const keys = imageIds.map((_, index) => "ABCDEFGH"[index] ?? String(index));
  return `第 ${pageNumber} 页：${imageIds.length} 张图片可能是同一组选项 ${keys.at(0) ?? "A"}-${keys.at(-1) ?? "?"}`;
}

// ── 位图编码（08b §4.3）──────────────────────────────────────

const PNG_CONTENT_TYPE: ImageContentType = "image/png";
const JPEG_CONTENT_TYPE: ImageContentType = "image/jpeg";
/** 无透明通道时 JPEG 的质量——08b §4.3 写死的 92。 */
const XOBJECT_JPEG_QUALITY = 0.92;

function createDefaultCanvas(width: number, height: number): HTMLCanvasElement {
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  return canvas;
}

/** 原始像素 → `ImageData`：RGBA 直拷、RGB 补 1.0 的 alpha。 */
function bitmapToImageData(bitmap: PdfBitmapLike): ImageData {
  const { width, height, data, kind } = bitmap;
  if (!data) throw new Error(`位图 ${width}×${height} 没有可用的像素数据`);
  if (kind === IMAGE_KIND_GRAYSCALE_1BPP) {
    // 1bpp 位图（线条/掩码）需要按位解包，本阶段不做——交给渲染裁剪回退（08b §一）。
    throw new Error("暂不支持 1bpp 灰度位图的直接编码，改用渲染裁剪回退");
  }
  const rgba = new Uint8ClampedArray(width * height * 4);
  if (kind === IMAGE_KIND_RGB_24BPP || data.length === width * height * 3) {
    for (let pixel = 0, src = 0, dst = 0; pixel < width * height; pixel += 1, src += 3, dst += 4) {
      rgba[dst] = Number(data[src] ?? 0);
      rgba[dst + 1] = Number(data[src + 1] ?? 0);
      rgba[dst + 2] = Number(data[src + 2] ?? 0);
      rgba[dst + 3] = 255;
    }
  } else {
    rgba.set(data as unknown as ArrayLike<number>);
  }
  return new ImageData(rgba, width, height);
}

function canvasToBlob(
  canvas: HTMLCanvasElement,
  contentType: ImageContentType,
  quality?: number,
): Promise<Blob> {
  return new Promise((resolve, reject) => {
    canvas.toBlob(
      (blob) => {
        // 位图已编码进 blob，canvas 不再需要——立即释放（同页图渲染的纪律）。
        canvas.width = 1;
        canvas.height = 1;
        if (blob) resolve(blob);
        else reject(new Error("canvas.toBlob 返回 null：无法编码 XObject 位图"));
      },
      contentType,
      quality,
    );
  });
}

/**
 * 默认编码器：把 pdf.js 的解码位图重新编码成可直传的 blob（08b §4.3）。
 *
 * - 带透明通道（`RGBA_32BPP`，或 `kind` 缺失但走的是 `ImageBitmap` 路径）→ **PNG**；
 *   存 JPEG 会把透明区压成黑底，几何图形题最易中招。
 * - 无透明通道 → **JPEG quality 92**。
 *
 * `bitmap` 字段（浏览器路径的 `ImageBitmap`）优先于原始 `data`；两者都没有就交给调用方
 * 退化成"只有几何信息"。编码产物按内容寻址（sha256），与后端
 * `storage_keys.xobject_key` 的 key 模板对上。
 */
export async function encodePdfBitmap(
  bitmap: PdfBitmapLike,
  createCanvas: (width: number, height: number) => HTMLCanvasElement = createDefaultCanvas,
): Promise<EncodedXobject> {
  const canvas = createCanvas(bitmap.width, bitmap.height);
  const context = canvas.getContext("2d");
  if (!context) throw new Error("无法获取 canvas 2D 上下文：不能编码 XObject 位图");

  if (bitmap.bitmap) {
    context.drawImage(bitmap.bitmap, 0, 0);
  } else {
    context.putImageData(bitmapToImageData(bitmap), 0, 0);
  }

  const hasAlpha = bitmap.kind === undefined || bitmap.kind === IMAGE_KIND_RGBA_32BPP;
  const contentType = hasAlpha ? PNG_CONTENT_TYPE : JPEG_CONTENT_TYPE;
  const blob = await canvasToBlob(
    canvas,
    contentType,
    hasAlpha ? undefined : XOBJECT_JPEG_QUALITY,
  );

  return {
    blob,
    sha256: await sha256Hex(blob),
    size: blob.size,
    contentType,
    extension: extensionForContentType(contentType),
  };
}

// ── 入口 ────────────────────────────────────────────────────

export interface BuildPageArtifactsOptions {
  page: PdfPageLike;
  pageNumber: number;
  /** 测试注入点；生产缺省走 `encodePdfBitmap`。 */
  encodeBitmap?: BitmapEncoder;
}

/**
 * 提取一页的路径 A 产物。**在渲染这一页之后调用**（否则 `page.objs` 还是空的，见文件头
 * spike 说明）：文字层与图片几何不依赖渲染，位图编码依赖。
 */
export async function buildPageArtifacts(
  options: BuildPageArtifactsOptions,
): Promise<PageArtifacts> {
  const { page, pageNumber, encodeBitmap = encodePdfBitmap } = options;
  const { width, height } = pageDimensions(page);

  const textContent = await page.getTextContent();
  const readingOrder = reconstructReadingOrderDetailed(toTextItems(textContent.items), {
    pageWidth: width,
    pageHeight: height,
  });

  const rawOps = await page.getOperatorList();
  const ops: OperatorList = { fnArray: rawOps.fnArray, argsArray: rawOps.argsArray };
  const extracted: ExtractedImage[] = extractImages(
    ops,
    safeObjectStore(page.objs),
    pageNumber,
    width,
    height,
  );

  const candidates: OptionCandidate[] = extracted.map((image) => ({
    imageId: image.imageId,
    pageNumber: image.pageNumber,
    box: image.box,
  }));
  const hints = groupOptions(candidates).map((group) =>
    describeOptionGroup(
      pageNumber,
      group.images.map((image) => image.imageId),
    ),
  );

  const images: XobjectArtifact[] = [];
  for (const image of extracted) {
    let encoded: EncodedXobject | null = null;
    const bitmap = readBitmap(page.objs, image.imageId);
    if (bitmap) {
      try {
        encoded = await encodeBitmap(bitmap);
      } catch {
        // 位图存在但编码失败（如 1bpp 灰度）——保留几何信息，不伪造位图。
        encoded = null;
      }
    }
    images.push({
      imageId: image.imageId,
      pageNumber: image.pageNumber,
      box: image.box,
      nativeWidth: image.nativeWidth,
      nativeHeight: image.nativeHeight,
      encoded,
    });
  }

  return {
    pageNumber,
    width,
    height,
    textLayer: { text: readingOrder.text },
    imageHypotheses: { hints },
    images,
    lines: readingOrder.lines,
    text: readingOrder.text,
  };
}
