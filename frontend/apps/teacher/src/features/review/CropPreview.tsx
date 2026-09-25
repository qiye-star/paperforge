/**
 * 裁剪预览 —— docs/plan/10 §3.4、docs/rebuild/10 §2.4。
 *
 * 旧 `ReviewWorkspace.tsx` 里 `CropPreview` 只有**一个** `useEffect([bbox, imageUrl])`：由于
 * `bbox` 在每次 pointermove 都会变，拖拽时每一帧都 `new Image()` 重新解码整张页面图，且卸载时
 * 没有 abort。这里拆成**两个** effect：
 *
 * 1. **解码只依赖 `imageUrl`**——URL 不变就绝不重新解码。加一个 `cancelled` 标志（cleanup 里
 *    置位、`onload` 里检查）：卸载或 URL 切换后过期的 `onload` 必须直接丢弃，不能把旧图
 *    `drawImage` 到画布上。这是旧代码"卸载时没有 abort"那条注记的落地，也是文档 10 给的样例
 *    代码本身没处理的一处。
 * 2. **重绘只依赖 `bbox`**——只是便宜的 canvas 位图搬运，走 `requestAnimationFrame` 合并同一帧
 *    内的多次变化，不涉及任何解码。
 *
 * 验证方式（docs/rebuild/10 §2.4）：拖拽过程中打开 DevTools Performance，应看不到任何
 * `Image decode`/`new Image()` 记录，只有受 rAF 节奏约束的 `Canvas` 绘制调用。
 */

import { useEffect, useRef } from "react";

import type { BBox } from "./reviewMachine";

export interface CropPreviewProps {
  bbox: BBox;
  imageUrl: string;
}

/** 预览画布宽度固定 440px（沿用旧实现的常量），高度按裁剪区宽高比推出，有下限。 */
const PREVIEW_WIDTH = 440;
const PREVIEW_MIN_HEIGHT = 130;

export function CropPreview({ bbox, imageUrl }: CropPreviewProps) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const imageRef = useRef<HTMLImageElement | null>(null);

  // 重绘函数每帧从最新闭包取——两个 effect 都通过这个 ref 调用它，避免把 bbox 塞进解码 effect
  // 的依赖里（那样就退回旧 bug 了）。
  const drawRef = useRef<() => void>(() => {});
  drawRef.current = () => {
    const canvas = canvasRef.current;
    const image = imageRef.current;
    if (!canvas || !image) return;
    const naturalWidth = image.naturalWidth;
    const naturalHeight = image.naturalHeight;
    if (!naturalWidth || !naturalHeight) return;
    const sourceX = (naturalWidth * bbox.x) / 100;
    const sourceY = (naturalHeight * bbox.y) / 100;
    const sourceWidth = (naturalWidth * bbox.width) / 100;
    const sourceHeight = (naturalHeight * bbox.height) / 100;
    if (sourceWidth <= 0 || sourceHeight <= 0) return;
    canvas.width = PREVIEW_WIDTH;
    canvas.height = Math.max(PREVIEW_MIN_HEIGHT, Math.round((PREVIEW_WIDTH * sourceHeight) / sourceWidth));
    canvas
      .getContext("2d")
      ?.drawImage(
        image,
        sourceX,
        sourceY,
        sourceWidth,
        sourceHeight,
        0,
        0,
        canvas.width,
        canvas.height,
      );
  };

  // effect 1：图片只在 URL 变化时加载一次。
  useEffect(() => {
    let cancelled = false;
    const image = new Image();
    image.onload = () => {
      // 卸载 / URL 切换后过期的 onload —— 绝不能绘制。
      if (cancelled) return;
      imageRef.current = image;
      drawRef.current();
    };
    image.src = imageUrl;
    return () => {
      cancelled = true;
      image.onload = null;
      imageRef.current = null;
    };
  }, [imageUrl]);

  // effect 2：bbox 变化只重画（rAF 合并），不重新解码。
  useEffect(() => {
    const frame = requestAnimationFrame(() => drawRef.current());
    return () => cancelAnimationFrame(frame);
  }, [bbox]);

  return <canvas ref={canvasRef} className="crop-preview-canvas" />;
}
