/**
 * `compressImage`（docs/rebuild/13 §4.5、Task 10）的压缩流程契约：`createBitmap`/`createCanvas`
 * 全部注入假实现，不依赖 happy-dom 的 canvas（真实 `OffscreenCanvas`/`<canvas>` 只在浏览器里
 * 用，见文件内 `compressImage` 的默认实现）。跑在 vitest 默认的 node 环境。
 */
import { describe, expect, it, vi } from "vitest";

import { compressImage, type CompressImageDeps } from "./compressImage";

describe("compressImage", () => {
  it("假 bitmap 4000x3000 → 画布 2000x1500，toBlob 用 image/jpeg 与 0.85", async () => {
    const fakeBitmap = { width: 4000, height: 3000, close: vi.fn() };
    const drawImage = vi.fn();
    const resultBlob = new Blob(["jpeg-bytes"], { type: "image/jpeg" });
    const toBlob = vi.fn(async () => resultBlob);
    const fakeCanvas = { getContext: vi.fn(() => ({ drawImage })), toBlob };
    const createCanvas = vi.fn(() => fakeCanvas);
    const createBitmap = vi.fn(async () => fakeBitmap);
    const deps: CompressImageDeps = { createBitmap, createCanvas };

    const file = new Blob(["fake-image-bytes"], { type: "image/png" });
    const result = await compressImage(file, deps);

    expect(createBitmap).toHaveBeenCalledWith(file);
    expect(createCanvas).toHaveBeenCalledWith(2000, 1500);
    expect(drawImage).toHaveBeenCalledWith(fakeBitmap, 0, 0, 2000, 1500);
    expect(toBlob).toHaveBeenCalledWith("image/jpeg", 0.85);
    expect(fakeBitmap.close).toHaveBeenCalled();

    expect(result).toEqual({
      blob: resultBlob,
      width: 2000,
      height: 1500,
      contentType: "image/jpeg",
    });
  });

  it("已经在尺寸范围内的图片不缩放，仍统一转成 JPEG（含超限的 PNG）", async () => {
    const fakeBitmap = { width: 1200, height: 900 };
    const drawImage = vi.fn();
    const resultBlob = new Blob(["jpeg-bytes"], { type: "image/jpeg" });
    const toBlob = vi.fn(async () => resultBlob);
    const createCanvas = vi.fn(() => ({ getContext: () => ({ drawImage }), toBlob }));
    const createBitmap = vi.fn(async () => fakeBitmap);

    const file = new Blob([new Uint8Array(11 * 1024 * 1024)], { type: "image/png" });
    const result = await compressImage(file, { createBitmap, createCanvas });

    expect(createCanvas).toHaveBeenCalledWith(1200, 900);
    expect(toBlob).toHaveBeenCalledWith("image/jpeg", 0.85);
    expect(result.contentType).toBe("image/jpeg");
  });

  it("拿不到 2D 上下文时抛错", async () => {
    const createBitmap = vi.fn(async () => ({ width: 100, height: 100 }));
    const createCanvas = vi.fn(() => ({ getContext: () => null, toBlob: vi.fn() }));

    await expect(compressImage(new Blob(["x"]), { createBitmap, createCanvas })).rejects.toThrow();
  });
});
