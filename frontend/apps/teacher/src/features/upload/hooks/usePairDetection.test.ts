/**
 * 配对检测接线的测试——docs/plan/10 §2.4。
 *
 * 检测逻辑本身（标记顺序、词干归一化、同角色先到先得）在 `@jianti/domain` 的
 * `paper-answer-pairing.ts` 里有完整单测，这里**不重复测它**；只钉住本模块加的三件事：
 * 把 `PaperAnswerPairing` 提成 `hasPairs`，以及空选择不产生"一份叫空字符串的文件"。
 *
 * `usePairDetection` 是个三行 `useMemo` 壳（repo 里没有 testing-library，不引 jsdom 测 hook）；
 * 它的记忆化键与归一化逻辑都在这条纯函数里，测这里就够。
 */
import { describe, expect, it } from "vitest";

import { detectSelectionPairs } from "./usePairDetection";

describe("detectSelectionPairs", () => {
  it("试卷 + 答案卷配成一组，另有未配对文件", () => {
    const detection = detectSelectionPairs([
      "2020数学试卷.pdf",
      "2020数学答案卷.pdf",
      "读书笔记.pdf",
    ]);

    expect(detection.hasPairs).toBe(true);
    expect(detection.groups).toEqual([
      { stem: "2020数学", paper: "2020数学试卷.pdf", answer: "2020数学答案卷.pdf" },
    ]);
    expect(detection.unpaired).toEqual(["读书笔记.pdf"]);
  });

  it("没有配对时 hasPairs 为 false，全部落入 unpaired", () => {
    const detection = detectSelectionPairs(["读书笔记.pdf", "讲义.pdf"]);

    expect(detection.hasPairs).toBe(false);
    expect(detection.groups).toEqual([]);
    expect(detection.unpaired).toEqual(["读书笔记.pdf", "讲义.pdf"]);
  });

  it("只有单侧的标记也不算配对（不猜）", () => {
    const detection = detectSelectionPairs(["2020数学试卷.pdf"]);

    expect(detection.hasPairs).toBe(false);
    expect(detection.unpaired).toEqual(["2020数学试卷.pdf"]);
  });

  it("空选择不产生配对，也不会造出一份空文件名", () => {
    const detection = detectSelectionPairs([]);

    expect(detection.hasPairs).toBe(false);
    expect(detection.groups).toEqual([]);
    expect(detection.unpaired).toEqual([]);
  });
});
