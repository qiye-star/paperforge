/**
 * PDF 内嵌图片（XObject）提取——docs/rebuild/08b §4.1/§4.2。现有做法（视觉模型估计
 * 百分比 bbox → 从渲染 JPEG 裁剪）有三重损失：估算误差、被渲染倍率封顶的分辨率、JPEG
 * 二次压缩。PDF 里的图片本身是独立 XObject，带精确页面坐标、真实尺寸与原始像素，
 * 这个模块负责把它们从 `page.getOperatorList()` 里走一遍 CTM 读出来。
 *
 * ## CTM 的 save/restore 必须正确入栈出栈——这是最容易写错的一处
 *
 * `paintImageXObject` 前面的一串 `save`/`transform`/…/`restore` 决定了图片最终落在
 * 页面的哪个位置；`restore` 弹栈弹错一次，后面所有图片的坐标都会连锁错位，且不会有任何
 * 类型错误或运行时异常提示——这正是 §4.2 反复强调、也是 `docs/rebuild/16` 用黄金坐标
 * 单独验证这一步的原因。
 *
 * `walkOperatorList` 只依赖 pdf.js `getOperatorList()` 返回值的形状（`fnArray`/
 * `argsArray`）与 `OPS` 常量，不依赖 `PDFPageProxy` 本身——纯函数，不需要真实渲染过的
 * 页面就能单测，这也是黄金坐标测试不需要真的解码图片像素就能跑的原因。
 */

import { OPS } from "pdfjs-dist";
import { ptXToPercent, ptYToPercent } from "./coords.ts";

export interface OperatorList {
  fnArray: readonly number[];
  argsArray: readonly (readonly unknown[])[];
}

/** 一次 `2x3` 仿射矩阵，与 PDF 变换矩阵 `[a, b, c, d, e, f]` 同形状。 */
type Matrix = readonly [number, number, number, number, number, number];

const IDENTITY: Matrix = [1, 0, 0, 1, 0, 0];

function multiply(a: Matrix, b: Matrix): Matrix {
  return [
    a[0] * b[0] + a[2] * b[1],
    a[1] * b[0] + a[3] * b[1],
    a[0] * b[2] + a[2] * b[3],
    a[1] * b[2] + a[3] * b[3],
    a[0] * b[4] + a[2] * b[5] + a[4],
    a[1] * b[4] + a[3] * b[5] + a[5],
  ];
}

function isMatrixArgs(args: readonly unknown[]): args is Matrix {
  return args.length === 6 && args.every((v) => typeof v === "number");
}

/** 一张图片在 PDF 原生坐标系下的位置——pt 单位，原点左下，与页面坐标同源。 */
export interface RawImagePlacement {
  imageId: string;
  x: number;
  y: number;
  width: number;
  height: number;
}

/**
 * 走一遍 operator list，用 CTM 栈还原每一次 `paintImageXObject`/
 * `paintInlineImageXObject` 时图片在页面上的位置。PDF 图片 XObject 的约定：CTM 把
 * `[0,1]×[0,1]` 的单位正方形映射到图片的实际占位——`(ctm[4], ctm[5])`（平移分量）
 * 是图片左下角，`|ctm[0]|`/`|ctm[3]|`（缩放分量的绝对值）是宽高；取绝对值是因为
 * 某些镜像/翻转变换会让缩放分量带负号，坐标系本身不因此改变。
 *
 * 不解析图片的实际像素——`page.objs.get(imageId)` 只有在这一页真的渲染过之后才可用
 * （pdf.js 在渲染时才会去解码 XObject），这个函数只关心运算符流本身携带的几何信息，
 * 不依赖渲染是否发生过。
 */
export function walkOperatorList(ops: OperatorList): RawImagePlacement[] {
  let ctm: Matrix = IDENTITY;
  const stack: Matrix[] = [];
  const placements: RawImagePlacement[] = [];

  for (let k = 0; k < ops.fnArray.length; k++) {
    const fn = ops.fnArray[k];
    const args = ops.argsArray[k] ?? [];

    if (fn === OPS.save) {
      stack.push(ctm);
    } else if (fn === OPS.restore) {
      ctm = stack.pop() ?? ctm;
    } else if (fn === OPS.transform && isMatrixArgs(args)) {
      ctm = multiply(ctm, args);
    } else if (fn === OPS.paintImageXObject || fn === OPS.paintInlineImageXObject) {
      const imageId = args[0];
      if (typeof imageId !== "string") continue;
      placements.push({
        imageId,
        x: ctm[4],
        y: ctm[5],
        width: Math.abs(ctm[0]),
        height: Math.abs(ctm[3]),
      });
    }
  }

  return placements;
}

export interface PercentBox {
  x: number;
  y: number;
  width: number;
  height: number;
}

/**
 * PDF 原生坐标（pt，原点左下）→ 后端 `ParsedImage` 约定的坐标系（0-100 百分比，
 * 原点左上，x 向右、y 向下——见 `jianti_domains.ingestion.schema.ParsedImage` 的
 * 硬约束 1）。这个转换必须在前端做——后端的 `ParsedImage` 只接受一种坐标系，混进第二套
 * 会在题图裁剪时静默错位，且没有任何类型检查能发现。基础换算复用 `coords.ts`——
 * `readingOrder.ts` 的文字行坐标也要用同一套公式，见该模块说明。
 */
export function toPercentBox(
  placement: RawImagePlacement,
  pageWidth: number,
  pageHeight: number,
): PercentBox {
  const topLeftYPt = placement.y + placement.height;
  return {
    x: ptXToPercent(placement.x, pageWidth),
    y: ptYToPercent(topLeftYPt, pageHeight),
    width: (placement.width / pageWidth) * 100,
    height: (placement.height / pageHeight) * 100,
  };
}

/** `page.objs.get()` 的最小形状——真实 pdf.js 位图对象在这个模块只关心宽高。 */
export interface ResolvedBitmap {
  width: number;
  height: number;
}

/** `PDFPageProxy.objs` 的最小形状。 */
export interface PageObjectStore {
  get(id: string): ResolvedBitmap | undefined;
}

export interface ExtractedImage {
  imageId: string;
  pageNumber: number;
  box: PercentBox;
  nativeWidth: number | null;
  nativeHeight: number | null;
}

/**
 * 完整提取一页的图片：走 CTM、转换坐标系、尝试补上原始像素尺寸。`objs` 只有在这一页
 * 已经渲染过之后才会真正解析出位图——教师端的实际调用时机是"渲染完页面 JPEG 之后顺手
 * 提取"（08b 文档 §一），此时 `page.objs` 早已经在渲染过程中被填充；提前调用（比如在
 * 一个从未 render 过的页面上）会让每一张图的 `nativeWidth`/`nativeHeight` 都是
 * `null`——几何信息（`box`）不受影响，因为它只来自 operator list 本身，不依赖位图
 * 是否已解析。
 */
export function extractImages(
  ops: OperatorList,
  objs: PageObjectStore,
  pageNumber: number,
  pageWidth: number,
  pageHeight: number,
): ExtractedImage[] {
  return walkOperatorList(ops).map((placement) => {
    const bitmap = objs.get(placement.imageId);
    return {
      imageId: placement.imageId,
      pageNumber,
      box: toPercentBox(placement, pageWidth, pageHeight),
      nativeWidth: bitmap?.width ?? null,
      nativeHeight: bitmap?.height ?? null,
    };
  });
}
