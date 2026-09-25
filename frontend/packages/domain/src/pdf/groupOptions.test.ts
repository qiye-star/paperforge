/// <reference types="node" />
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { getDocument } from "pdfjs-dist/legacy/build/pdf.mjs";
import { describe, expect, it } from "vitest";
import { extractImages } from "./extractImages";
import { groupOptions, type OptionCandidate } from "./groupOptions";

const FIXTURE_PATH = fileURLToPath(
  new URL("../../../../../docs/pdf_test/2020答案.pdf", import.meta.url),
);

function candidate(imageId: string, pageNumber: number, x: number, y: number, width: number, height: number): OptionCandidate {
  return { imageId, pageNumber, box: { x, y, width, height } };
}

describe("groupOptions against the real 2020答案.pdf page 2 fixture", () => {
  it("后 4 张图归为一组并映射 A/B/C/D，第 1 张（题干配图）不入组", async () => {
    const data = new Uint8Array(readFileSync(FIXTURE_PATH));
    const pdf = await getDocument({ data }).promise;
    const page = await pdf.getPage(2);
    const ops = await page.getOperatorList();
    const objs = { get: () => undefined }; // 几何分组不需要位图，坐标已经足够。

    const images = extractImages(ops, objs, 2, page.view[2] ?? 0, page.view[3] ?? 0);
    expect(images).toHaveLength(5);

    const candidates: OptionCandidate[] = images.map((img) => ({
      imageId: img.imageId,
      pageNumber: img.pageNumber,
      box: img.box,
    }));

    const groups = groupOptions(candidates);
    expect(groups).toHaveLength(1);

    const [group] = groups;
    expect(group?.images).toHaveLength(4);
    expect(group?.optionKeys).toEqual(["A", "B", "C", "D"]);
    // 第一张图（题干配图，x 明显偏左）不应该出现在分组结果里。
    const groupedIds = new Set(group?.images.map((i) => i.imageId));
    expect(groupedIds.has(images[0]?.imageId ?? "")).toBe(false);
  });
});

describe("groupOptions（合成数据）", () => {
  it("x 对齐、y 等距、尺寸相近、数量 4——判定为一组，按从上到下映射 A-D", () => {
    const candidates = [
      candidate("img1", 1, 10, 10, 20, 20),
      candidate("img2", 1, 10, 30, 20, 20),
      candidate("img3", 1, 10, 50, 20, 20),
      candidate("img4", 1, 10, 70, 20, 20),
    ];
    const groups = groupOptions(candidates);
    expect(groups).toHaveLength(1);
    expect(groups[0]?.optionKeys).toEqual(["A", "B", "C", "D"]);
    expect(groups[0]?.images.map((i) => i.imageId)).toEqual(["img1", "img2", "img3", "img4"]);
  });

  it("x 未对齐（超过 2 个百分点）——不成组", () => {
    const candidates = [
      candidate("img1", 1, 10, 10, 20, 20),
      candidate("img2", 1, 20, 30, 20, 20), // x 差 10 > 2
    ];
    expect(groupOptions(candidates)).toHaveLength(0);
  });

  it("y 间距不均匀（标准差超过均值 25%）时 3 张图不整体成组，但 2 张的子集仍合法（2 张图只有 1 个间距，天然「等距」，不是 bug）", () => {
    const candidates = [
      candidate("img1", 1, 10, 0, 20, 20),
      candidate("img2", 1, 10, 20, 20, 20), // 间距 20
      candidate("img3", 1, 10, 24, 20, 20), // 间距 4，三者一起波动远超 25%
    ];
    const groups = groupOptions(candidates);
    expect(groups).toHaveLength(1);
    // 贪心从头开始尝试最大窗口：3 张一起不满足 → 缩到 2 张（img1+img2）满足 → 成组；
    // 剩下的 img3 因为只剩 1 张、数量不足 2，不再参与任何分组。
    expect(groups[0]?.images.map((i) => i.imageId)).toEqual(["img1", "img2"]);
  });

  it("尺寸差异过大（面积极差超过均值 60%）——不成组", () => {
    const candidates = [
      candidate("img1", 1, 10, 10, 10, 10), // 面积 100
      candidate("img2", 1, 10, 30, 30, 30), // 面积 900，极差 800 远超均值 500 的 60%
    ];
    expect(groupOptions(candidates)).toHaveLength(0);
  });

  it("只有 1 张图——数量不足 2，不成组", () => {
    const candidates = [candidate("img1", 1, 10, 10, 20, 20)];
    expect(groupOptions(candidates)).toHaveLength(0);
  });

  it("超过 8 张全部满足几何条件时，只取前 8 张成组，多出的不入组", () => {
    const candidates = Array.from({ length: 9 }, (_, i) =>
      candidate(`img${i + 1}`, 1, 10, i * 20, 20, 20),
    );
    const groups = groupOptions(candidates);
    expect(groups).toHaveLength(1);
    expect(groups[0]?.images).toHaveLength(8);
  });

  it("不同页的图片不会被归到同一组", () => {
    const candidates = [
      candidate("img1", 1, 10, 10, 20, 20),
      candidate("img2", 2, 10, 30, 20, 20),
    ];
    expect(groupOptions(candidates)).toHaveLength(0);
  });

  it("一页内可以有多组互不相邻的选项组", () => {
    const groupOne = [
      candidate("a1", 1, 10, 0, 20, 20),
      candidate("a2", 1, 10, 20, 20, 20),
    ];
    const groupTwo = [
      candidate("b1", 1, 200, 0, 20, 20),
      candidate("b2", 1, 200, 20, 20, 20),
    ];
    const groups = groupOptions([...groupOne, ...groupTwo]);
    expect(groups).toHaveLength(2);
  });

  it("恰好 2 张图、间距任意——y 只有一个间隙，天然满足「近似等距」", () => {
    const candidates = [
      candidate("img1", 1, 10, 10, 20, 20),
      candidate("img2", 1, 10, 999, 20, 20),
    ];
    expect(groupOptions(candidates)).toHaveLength(1);
  });

  it("空输入返回空数组", () => {
    expect(groupOptions([])).toEqual([]);
  });
});
