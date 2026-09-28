/**
 * 拍照上传前的前端压缩（docs/rebuild/13 §4.5、全局约束）：长边不超过 2000px、JPEG 质量
 * 0.85——即使原图是 PNG 也统一转成 JPEG（含超过 10MB 的 PNG）。尺寸计划复用
 * `@jianti/domain` 的 `planResize`，与自动保存等其它纯逻辑共享同一套常量。
 *
 * `createBitmap`/`createCanvas` 可注入：测试用假实现，不依赖 happy-dom 的 canvas；
 * 真机走默认实现（`createImageBitmap` + `OffscreenCanvas`，拿不到 `OffscreenCanvas` 时
 * 退回 `<canvas>` 元素）。`@jianti/domain` 本身不能直接调用 `window`/`document`，所以这层
 * 浏览器绑定放在 `apps/student` 里，不放进 domain 包。
 */
import { ANSWER_IMAGE_QUALITY, MAX_ANSWER_IMAGE_SIDE, planResize } from "@jianti/domain";

/** `createImageBitmap` 或等价假实现返回的最小形状——只需要宽高，`close` 可选。 */
export interface CompressImageBitmapLike {
  readonly width: number;
  readonly height: number;
  close?: () => void;
}

/** 2D 绘图上下文的最小形状：先铺白底（`fillStyle` + `fillRect`），再 `drawImage` 把位图画到目标尺寸。 */
export interface CompressImageDrawContext {
  fillStyle: unknown;
  fillRect(x: number, y: number, width: number, height: number): void;
  drawImage(bitmap: CompressImageBitmapLike, dx: number, dy: number, dWidth: number, dHeight: number): void;
}

/**
 * JPEG 没有透明通道：透明 PNG（截图、手写板导出）直接画到空画布再转 JPEG，透明处会变成黑底（M5）。
 * 转码前先铺一层白底——这是「纸」的颜色，不是界面色，所以写死 `#fff` 而不是读令牌。
 */
const JPEG_BACKGROUND = "#fff";

/** `createCanvas` 返回的最小形状：能拿 2D 上下文、能导出成 Blob。 */
export interface CompressImageCanvasLike {
  getContext(type: "2d"): CompressImageDrawContext | null;
  toBlob(type: string, quality: number): Promise<Blob>;
}

export interface CompressImageDeps {
  createBitmap: (file: Blob) => Promise<CompressImageBitmapLike>;
  createCanvas: (width: number, height: number) => CompressImageCanvasLike;
}

export interface CompressImageResult {
  blob: Blob;
  width: number;
  height: number;
  contentType: "image/jpeg";
}

function offscreenCanvasToBlob(canvas: OffscreenCanvas, type: string, quality: number): Promise<Blob> {
  return canvas.convertToBlob({ type, quality });
}

function htmlCanvasToBlob(canvas: HTMLCanvasElement, type: string, quality: number): Promise<Blob> {
  return new Promise((resolve, reject) => {
    canvas.toBlob((blob) => {
      if (blob) resolve(blob);
      else reject(new Error("canvas.toBlob 未产出 Blob"));
    }, type, quality);
  });
}

function defaultCreateCanvas(width: number, height: number): CompressImageCanvasLike {
  if (typeof OffscreenCanvas !== "undefined") {
    const canvas = new OffscreenCanvas(width, height);
    return {
      getContext: (type) => canvas.getContext(type) as CompressImageDrawContext | null,
      toBlob: (type, quality) => offscreenCanvasToBlob(canvas, type, quality),
    };
  }
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  return {
    getContext: (type) => canvas.getContext(type) as CompressImageDrawContext | null,
    toBlob: (type, quality) => htmlCanvasToBlob(canvas, type, quality),
  };
}

const defaultDeps: CompressImageDeps = {
  createBitmap: (file) => createImageBitmap(file, { imageOrientation: "from-image" }),
  createCanvas: defaultCreateCanvas,
};

export async function compressImage(file: Blob, deps: CompressImageDeps = defaultDeps): Promise<CompressImageResult> {
  const bitmap = await deps.createBitmap(file);
  const { width, height } = planResize(bitmap.width, bitmap.height, MAX_ANSWER_IMAGE_SIDE);
  const canvas = deps.createCanvas(width, height);
  try {
    const ctx = canvas.getContext("2d");
    if (!ctx) {
      throw new Error("无法获取画布的 2D 绘图上下文");
    }
    ctx.fillStyle = JPEG_BACKGROUND;
    ctx.fillRect(0, 0, width, height);
    ctx.drawImage(bitmap, 0, 0, width, height);
  } finally {
    // 拿不到上下文时也要释放位图（M6 的后半句）。
    bitmap.close?.();
  }
  const blob = await canvas.toBlob("image/jpeg", ANSWER_IMAGE_QUALITY);
  return { blob, width, height, contentType: "image/jpeg" };
}
