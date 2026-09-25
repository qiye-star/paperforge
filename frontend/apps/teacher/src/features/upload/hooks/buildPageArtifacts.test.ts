/**
 * `buildPageArtifacts` 的黄金夹具与线上形状测试——docs/rebuild/10 验收「每页的图片 XObject
 * 坐标与实测黄金值一致」、08b §4.4。
 *
 * 夹具直接搬 `frontend/packages/domain/src/pdf/extractImages.test.ts` 记录的 **2020答案.pdf
 * 第 2 页五张图**（同一批已实测的数值，不另造一组），并把它们还原成 pdf.js 的
 * `save / transform / paintImageXObject / restore` 运算符序列塞进一个手写假 page——不需要
 * 真实 PDF、不需要浏览器，就能验证"假 page → buildPageArtifacts → 与黄金值一致"。
 *
 * 坐标系提醒：黄金夹具给的是 **PDF 原生 pt**（原点左下），而 `buildPageArtifacts` 交给后端
 * 的是 **0-100 百分比、原点左上**（08b §4.2 / `coords.ts`）。因此期望值是从黄金 pt 按
 * 第 2 页真实尺寸（`594.95996 × 841.91998`，从该 PDF 实测得到，与 `page.view` 一致）换算
 * 出来的百分比——换算公式就是 `coords.ptXToPercent` / `ptYToPercent`，这里手写一遍是为了
 * 让断言不依赖被测代码自身的换算函数。
 */
import { OPS } from "pdfjs-dist";
import { describe, expect, it } from "vitest";

import { sha256Hex } from "../lib/checksum";
import {
  buildPageArtifacts,
  type EncodedXobject,
  type PdfBitmapLike,
  type PdfOperatorListLike,
  type PdfPageLike,
} from "./buildPageArtifacts";

/** 2020答案.pdf 第 2 页的真实页面尺寸（pt）——`page.view` 实测值。 */
const PAGE_WIDTH = 594.95996;
const PAGE_HEIGHT = 841.91998;

/** docs/rebuild/08b §4.4 实测的 5 张图（pt，原点左下）。与 domain 的黄金测试同一组数。 */
const GOLDEN_PLACEMENTS = [
  { imageId: "img_p1_1", x: 73, y: 636, width: 197, height: 134 },
  { imageId: "img_p1_2", x: 86, y: 460, width: 71, height: 46 },
  { imageId: "img_p1_3", x: 86, y: 408, width: 54, height: 52 },
  { imageId: "img_p1_4", x: 86, y: 350, width: 89, height: 58 },
  { imageId: "img_p1_5", x: 86, y: 291, width: 74, height: 60 },
];

/** 黄金 pt → 0-100 百分比、原点左上——与 `coords.ts` 同公式，独立写在这里当"期望值"。 */
function expectedPercentBox(g: (typeof GOLDEN_PLACEMENTS)[number]) {
  return {
    x: (g.x / PAGE_WIDTH) * 100,
    y: ((PAGE_HEIGHT - (g.y + g.height)) / PAGE_HEIGHT) * 100,
    width: (g.width / PAGE_WIDTH) * 100,
    height: (g.height / PAGE_HEIGHT) * 100,
  };
}

/**
 * 2020答案.pdf 第 2 页五张图的 **未取整** 百分比 box——`node --experimental-strip-types`
 * 探测真实 PDF 得到的原始 double（跑法同 `run-path-a.ts`）。黄金夹具里的整数 pt 是它们
 * 四舍五入的产物；这里用未取整值是为了让 `groupOptions` 的判据落在真值上（见下方
 * 「未取整几何」用例的说明）。
 */
const REAL_PERCENT_BOXES = [
  { imageId: "img_p1_1", x: 12.344270989236872, y: 8.44549756822724, width: 33.12352646196191, height: 15.975388254336679 },
  { imageId: "img_p1_2", x: 14.408348492589399, y: 39.84061188616917, width: 11.893016842968928, height: 5.4871983053651725 },
  { imageId: "img_p1_3", x: 14.408348492589399, y: 45.32780506040559, width: 9.140913505165557, height: 6.181780676048488 },
  { imageId: "img_p1_4", x: 14.506637724630172, y: 51.50958830201845, width: 15.03827751232387, height: 6.876362761669095 },
  { imageId: "img_p1_5", x: 14.506637724630172, y: 58.385939946241905, width: 12.384463003172801, height: 7.084737330342736 },
];

/** 百分比 box → 还原成 pdf.js 的 transform 参数（pt、原点左下）——`expectedPercentBox` 的逆运算。 */
function percentToTransformPt(box: {
  imageId: string;
  x: number;
  y: number;
  width: number;
  height: number;
}): { imageId: string; x: number; y: number; width: number; height: number } {
  const width = (box.width / 100) * PAGE_WIDTH;
  const height = (box.height / 100) * PAGE_HEIGHT;
  const x = (box.x / 100) * PAGE_WIDTH;
  const y = PAGE_HEIGHT * (1 - (box.y + box.height) / 100);
  return { imageId: box.imageId, x, y, width, height };
}

/** 由任意 box 列表生成运算符序列。 */
function operatorListFrom(
  boxes: readonly { imageId: string; x: number; y: number; width: number; height: number }[],
): PdfOperatorListLike {
  const fnArray: number[] = [];
  const argsArray: unknown[][] = [];
  const push = (fn: number, args: unknown[]): void => {
    fnArray.push(fn);
    argsArray.push(args);
  };
  for (const b of boxes) {
    push(OPS.save, []);
    push(OPS.transform, [b.width, 0, 0, b.height, b.x, b.y]);
    push(OPS.paintImageXObject, [b.imageId]);
    push(OPS.restore, []);
  }
  return { fnArray, argsArray };
}

/** 把黄金 pt 还原成 pdf.js 的运算符序列：每张图一个 save/transform/paint/restore。 */
function goldenOperatorList(): PdfOperatorListLike {
  return operatorListFrom(GOLDEN_PLACEMENTS);
}

function textItem(str: string, x: number, y: number, fontSize = 12): unknown {
  return { str, transform: [fontSize, 0, 0, fontSize, x, y], width: 20, height: fontSize };
}

interface FakePageInit {
  items: readonly unknown[];
  ops: PdfOperatorListLike;
  bitmaps?: Record<string, PdfBitmapLike>;
}

function fakePage(init: FakePageInit): PdfPageLike {
  return {
    view: [0, 0, PAGE_WIDTH, PAGE_HEIGHT],
    getTextContent: async () => ({ items: init.items }),
    getOperatorList: async () => init.ops,
    objs: {
      get: (id: string) => init.bitmaps?.[id],
      has: (id: string) => Boolean(init.bitmaps?.[id]),
    },
  };
}

describe("buildPageArtifacts 的 XObject 坐标（黄金夹具）", () => {
  it("五张图的百分比 box 与黄金值换算一致，顺序不变", async () => {
    const artifacts = await buildPageArtifacts({
      page: fakePage({ items: [textItem("第 1 题", 50, 800)], ops: goldenOperatorList() }),
      pageNumber: 2,
    });

    expect(artifacts.images).toHaveLength(5);
    artifacts.images.forEach((image, index) => {
      const golden = GOLDEN_PLACEMENTS[index];
      expect(golden).toBeDefined();
      if (!golden) return;
      const expected = expectedPercentBox(golden);
      expect(image.imageId).toBe(golden.imageId);
      expect(image.pageNumber).toBe(2);
      expect(image.box.x).toBeCloseTo(expected.x, 6);
      expect(image.box.y).toBeCloseTo(expected.y, 6);
      expect(image.box.width).toBeCloseTo(expected.width, 6);
      expect(image.box.height).toBeCloseTo(expected.height, 6);
    });
  });

  it("未渲染（page.objs 为空）时几何仍完整，位图为 null——不伪造", async () => {
    const artifacts = await buildPageArtifacts({
      page: fakePage({ items: [], ops: goldenOperatorList() }),
      pageNumber: 2,
    });

    expect(artifacts.images.map((image) => image.encoded)).toEqual([null, null, null, null, null]);
    for (const image of artifacts.images) {
      expect(image.nativeWidth).toBeNull();
      expect(image.nativeHeight).toBeNull();
      expect(image.box.width).toBeGreaterThan(0);
    }
  });
});

describe("buildPageArtifacts 的线上形状", () => {
  it("text_layer = {text}、image_hypotheses = {hints}，且没有多余键", async () => {
    const artifacts = await buildPageArtifacts({
      page: fakePage({
        items: [textItem("第 1 题 下列关于植物生长的说法正确的是", 50, 800)],
        ops: goldenOperatorList(),
      }),
      pageNumber: 2,
    });

    // pages.text_layer 的线上格式（service.py::_flatten_text_layer）：
    //   {"text": "这一页阅读顺序重建后的纯文本"}
    expect(artifacts.textLayer).toEqual({ text: artifacts.text });
    expect(Object.keys(artifacts.textLayer)).toEqual(["text"]);
    expect(artifacts.textLayer.text).toContain("下列关于植物生长的说法");

    // pages.image_hypotheses 的线上格式（service.py::_flatten_image_hypotheses）：
    //   {"hints": ["自然语言描述的候选区域", ...]}
    // 只断言形状与模板——真值由下方「未取整几何」用例按真实坐标钉死。
    expect(Object.keys(artifacts.imageHypotheses)).toEqual(["hints"]);
    for (const hint of artifacts.imageHypotheses.hints) {
      expect(hint).toMatch(/^第 \d+ 页：\d+ 张图片可能是同一组选项 [A-H]-[A-H]$/);
    }
  });

  it("用未取整的真实几何能复现文档记录的单一 A-D 分组", async () => {
    // 这段是 08b §4.4 / run-path-a.ts 记录的 2020答案 p2 真实结果：img_p1_1 因 x 与其余
    // 四张差 2.06 个百分点（> 页宽 2% 阈值）被分到另一个簇，剩下 4 张归成一组 A-D。
    //
    // 注意：黄金夹具里的整数 pt 是四舍五入的，直接用它们会让这一组的「面积极差 ≤ 均值 60%」
    // 判据刚好翻过阈值（实测：取整后极差/均值 ≈ 47.0/78.1 = 60.2%，未取整是 46.90/78.23 =
    // 59.96%——余量不到 0.05 个百分点），从而裂成两组 A-B。因此该用例必须用未取整值，
    // 否则测的是取整噪声而不是产品行为。这条敏感性本身值得记入报告。
    const ops = operatorListFrom(REAL_PERCENT_BOXES.map(percentToTransformPt));
    const artifacts = await buildPageArtifacts({
      page: fakePage({ items: [], ops }),
      pageNumber: 2,
    });

    // 坐标往返一致（百分比 → pt → 百分比）。
    expect(artifacts.images.map((image) => image.imageId)).toEqual(
      REAL_PERCENT_BOXES.map((box) => box.imageId),
    );
    artifacts.images.forEach((image, index) => {
      const expected = REAL_PERCENT_BOXES[index];
      expect(expected).toBeDefined();
      if (!expected) return;
      expect(image.box.x).toBeCloseTo(expected.x, 9);
      expect(image.box.y).toBeCloseTo(expected.y, 9);
      expect(image.box.width).toBeCloseTo(expected.width, 9);
      expect(image.box.height).toBeCloseTo(expected.height, 9);
    });

    expect(artifacts.imageHypotheses).toEqual({
      hints: ["第 2 页：4 张图片可能是同一组选项 A-D"],
    });
  });

  it("拿到位图时按内容寻址编码（sha256 + 扩展名 + 原像素尺寸）", async () => {
    const bitmaps: Record<string, PdfBitmapLike> = {
      img_p1_1: { width: 400, height: 270, kind: 2, data: new Uint8Array(400 * 270 * 3) },
    };
    const encodeBitmap = async (bitmap: PdfBitmapLike): Promise<EncodedXobject> => {
      const blob = new Blob([`${bitmap.width}x${bitmap.height}`], { type: "image/jpeg" });
      return {
        blob,
        sha256: await sha256Hex(blob),
        size: blob.size,
        contentType: "image/jpeg",
        extension: "jpg",
      };
    };

    const artifacts = await buildPageArtifacts({
      page: fakePage({ items: [], ops: goldenOperatorList(), bitmaps }),
      pageNumber: 2,
      encodeBitmap,
    });

    const first = artifacts.images[0];
    expect(first?.nativeWidth).toBe(400);
    expect(first?.nativeHeight).toBe(270);
    expect(first?.encoded?.contentType).toBe("image/jpeg");
    expect(first?.encoded?.extension).toBe("jpg");
    expect(first?.encoded?.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(first?.encoded?.size).toBe(first?.encoded?.blob.size);
    // 其余四张没有位图。
    expect(artifacts.images.slice(1).map((image) => image.encoded)).toEqual([
      null,
      null,
      null,
      null,
    ]);
  });

  it("编码失败时保留几何、不抛异常（如 1bpp 灰度位图交给渲染裁剪回退）", async () => {
    const bitmaps: Record<string, PdfBitmapLike> = {
      img_p1_1: { width: 10, height: 10, kind: 1, data: new Uint8Array(20) },
    };
    const artifacts = await buildPageArtifacts({
      page: fakePage({ items: [], ops: goldenOperatorList(), bitmaps }),
      pageNumber: 2,
      encodeBitmap: async () => {
        throw new Error("1bpp 不支持");
      },
    });
    expect(artifacts.images[0]?.encoded).toBeNull();
    expect(artifacts.images[0]?.box.width).toBeGreaterThan(0);
  });
});

describe("page.objs 未解析时不得抛出", () => {
  it("真 pdf.js 的 objs.get 会抛异常，safeObjectStore 把它降级成 undefined", async () => {
    const page: PdfPageLike = {
      view: [0, 0, PAGE_WIDTH, PAGE_HEIGHT],
      getTextContent: async () => ({ items: [] }),
      getOperatorList: async () => goldenOperatorList(),
      objs: {
        has: () => false,
        get: () => {
          throw new Error("Requesting object that isn't resolved yet");
        },
      },
    };

    const artifacts = await buildPageArtifacts({ page, pageNumber: 2 });
    expect(artifacts.images).toHaveLength(5);
    expect(artifacts.images.every((image) => image.nativeWidth === null)).toBe(true);
  });
});
