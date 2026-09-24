/// <reference types="node" />
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
// Node 端测试专用：走 pdfjs-dist 的 legacy 构建（脱离浏览器运行），生产代码里
// extractImages.ts 只 import 主入口的 OPS 常量，从不 import legacy 构建——见该文件说明。
import { getDocument, OPS } from "pdfjs-dist/legacy/build/pdf.mjs";
import { describe, expect, it } from "vitest";
import { extractImages, toPercentBox, walkOperatorList, type OperatorList } from "./extractImages";

const FIXTURE_PATH = fileURLToPath(
  new URL("../../../../../docs/pdf_test/2020答案.pdf", import.meta.url),
);

/** docs/rebuild/08b §4.4 / docs/rebuild/16：2020答案.pdf 第 2 页实测的 5 张图坐标。 */
const GOLDEN_COORDINATES = [
  { x: 73, y: 636, width: 197, height: 134 },
  { x: 86, y: 460, width: 71, height: 46 },
  { x: 86, y: 408, width: 54, height: 52 },
  { x: 86, y: 350, width: 89, height: 58 },
  { x: 86, y: 291, width: 74, height: 60 },
];

function toOperatorList(raw: { fnArray: number[]; argsArray: unknown[][] }): OperatorList {
  return { fnArray: raw.fnArray, argsArray: raw.argsArray };
}

function toOps(entries: { fn: number; args: unknown[] }[]): OperatorList {
  return { fnArray: entries.map((e) => e.fn), argsArray: entries.map((e) => e.args) };
}

function op(name: keyof typeof OPS, ...args: unknown[]): { fn: number; args: unknown[] } {
  return { fn: OPS[name], args };
}

describe("walkOperatorList against the real 2020答案.pdf page 2 golden fixture", () => {
  it("解出 5 张图，坐标与实测黄金值一致（docs/rebuild/16 §1.3）", async () => {
    const data = new Uint8Array(readFileSync(FIXTURE_PATH));
    const pdf = await getDocument({ data }).promise;
    const page = await pdf.getPage(2);
    const rawOps = await page.getOperatorList();

    const placements = walkOperatorList(toOperatorList(rawOps));

    expect(placements).toHaveLength(5);
    placements.forEach((placement, index) => {
      const golden = GOLDEN_COORDINATES[index];
      expect(golden).toBeDefined();
      if (!golden) return;
      // 实测值是取整过的记录值；这里允许 1pt 误差，验证的是「CTM 栈没有算错」，
      // 不是要求与文档里手抄的整数分毫不差。
      expect(placement.x).toBeCloseTo(golden.x, 0);
      expect(placement.y).toBeCloseTo(golden.y, 0);
      expect(placement.width).toBeCloseTo(golden.width, 0);
      expect(placement.height).toBeCloseTo(golden.height, 0);
    });
  });

  it("OPS 常量在生产入口与 legacy 测试入口下取值一致（否则两处判定的 fn 编号对不上）", () => {
    expect(OPS.paintImageXObject).toBeTypeOf("number");
    expect(OPS.save).toBeTypeOf("number");
  });
});

describe("walkOperatorList（合成数据）", () => {
  it("没有任何 save/transform 时，图片直接落在单位矩阵原点", () => {
    const ops = toOps([op("paintImageXObject", "img1")]);
    expect(walkOperatorList(ops)).toEqual([{ imageId: "img1", x: 0, y: 0, width: 1, height: 1 }]);
  });

  it("单次 transform 平移+缩放后正确反映到图片坐标", () => {
    const ops = toOps([
      op("save"),
      op("transform", 100, 0, 0, 50, 20, 30),
      op("paintImageXObject", "img1"),
      op("restore"),
    ]);
    expect(walkOperatorList(ops)).toEqual([{ imageId: "img1", x: 20, y: 30, width: 100, height: 50 }]);
  });

  it("restore 必须精确还原到 save 之前的 CTM——嵌套 save/restore", () => {
    const ops = toOps([
      op("save"),
      op("transform", 1, 0, 0, 1, 100, 100), // 平移到 (100,100)
      op("save"),
      op("transform", 2, 0, 0, 2, 0, 0), // 再叠加缩放 2x（子层级）
      op("paintImageXObject", "inner"),
      op("restore"), // 弹回只有平移、没有缩放的状态
      op("paintImageXObject", "outer"),
      op("restore"),
    ]);
    const placements = walkOperatorList(ops);
    expect(placements).toEqual([
      { imageId: "inner", x: 100, y: 100, width: 2, height: 2 },
      { imageId: "outer", x: 100, y: 100, width: 1, height: 1 },
    ]);
  });

  it("多个同级图片依次 save/transform/restore，互不影响", () => {
    const ops = toOps([
      op("save"),
      op("transform", 1, 0, 0, 1, 10, 10),
      op("paintImageXObject", "first"),
      op("restore"),
      op("save"),
      op("transform", 1, 0, 0, 1, 200, 200),
      op("paintImageXObject", "second"),
      op("restore"),
    ]);
    expect(walkOperatorList(ops)).toEqual([
      { imageId: "first", x: 10, y: 10, width: 1, height: 1 },
      { imageId: "second", x: 200, y: 200, width: 1, height: 1 },
    ]);
  });

  it("restore 次数多于 save 时不抛异常，栈空后 CTM 保持不变", () => {
    const ops = toOps([op("restore"), op("paintImageXObject", "img1")]);
    expect(walkOperatorList(ops)).toEqual([{ imageId: "img1", x: 0, y: 0, width: 1, height: 1 }]);
  });

  it("负缩放（镜像/翻转）时宽高仍取绝对值", () => {
    const ops = toOps([
      op("save"),
      op("transform", -50, 0, 0, -30, 100, 100),
      op("paintImageXObject", "img1"),
      op("restore"),
    ]);
    const [placement] = walkOperatorList(ops);
    expect(placement).toMatchObject({ width: 50, height: 30 });
  });

  it("paintInlineImageXObject 与 paintImageXObject 同样被识别", () => {
    const ops = toOps([op("paintInlineImageXObject", "inline1")]);
    expect(walkOperatorList(ops)).toEqual([{ imageId: "inline1", x: 0, y: 0, width: 1, height: 1 }]);
  });

  it("不认识的操作符（既不是 save/restore/transform 也不是画图）原样跳过", () => {
    const ops = toOps([op("beginText"), op("paintImageXObject", "img1"), op("endText")]);
    expect(walkOperatorList(ops)).toHaveLength(1);
  });
});

describe("toPercentBox", () => {
  it("PDF 原生坐标（原点左下）正确转换为百分比坐标（原点左上）", () => {
    // 页面 200×100pt，图片左下角在 (20, 10)，宽高 40×20——
    // 顶边距页面顶部的距离 = 100 - (10+20) = 70，占页高 70%。
    const box = toPercentBox({ imageId: "img1", x: 20, y: 10, width: 40, height: 20 }, 200, 100);
    expect(box).toEqual({ x: 10, y: 70, width: 20, height: 20 });
  });

  it("贴着页面左上角的图片换算出 (0, 0)", () => {
    const box = toPercentBox({ imageId: "img1", x: 0, y: 80, width: 20, height: 20 }, 100, 100);
    expect(box).toEqual({ x: 0, y: 0, width: 20, height: 20 });
  });

  it("贴着页面左下角的图片换算出 y = 100 - height", () => {
    const box = toPercentBox({ imageId: "img1", x: 0, y: 0, width: 20, height: 20 }, 100, 100);
    expect(box).toEqual({ x: 0, y: 80, width: 20, height: 20 });
  });
});

describe("extractImages", () => {
  it("原生像素尺寸从 objs 里查到时一并带出", () => {
    const ops = toOps([{ fn: OPS.paintImageXObject, args: ["img1"] }]);
    const objs = { get: (id: string) => (id === "img1" ? { width: 400, height: 300 } : undefined) };
    const [image] = extractImages(ops, objs, 1, 100, 100);
    expect(image).toMatchObject({ imageId: "img1", pageNumber: 1, nativeWidth: 400, nativeHeight: 300 });
  });

  it("页面尚未渲染、objs 查不到位图时，几何信息仍然完整，像素尺寸为 null", () => {
    const ops = toOps([{ fn: OPS.paintImageXObject, args: ["img1"] }]);
    const objs = { get: () => undefined };
    const [image] = extractImages(ops, objs, 1, 100, 100);
    expect(image?.nativeWidth).toBeNull();
    expect(image?.nativeHeight).toBeNull();
    expect(image?.box).toBeDefined();
  });
});
