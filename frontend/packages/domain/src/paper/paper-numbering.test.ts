import { describe, expect, it } from "vitest";

import { chineseNumber, formatQuestionNumber, formatScore, sectionHeading, sectionScoreDetail } from "./paper-numbering";

describe("chineseNumber", () => {
  it.each([
    [0, "零"],
    [1, "一"],
    [10, "十"],
    [11, "十一"],
    [23, "二十三"],
    [100, "100"],
  ])("chineseNumber(%i) === %s", (value, expected) => {
    expect(chineseNumber(value)).toBe(expected);
  });
});

describe("formatQuestionNumber", () => {
  it("decimal → 1.", () => {
    expect(formatQuestionNumber(1, "decimal")).toBe("1.");
  });

  it("parenthesized → （1）", () => {
    expect(formatQuestionNumber(1, "parenthesized")).toBe("（1）");
  });

  it("chinese → 一、", () => {
    expect(formatQuestionNumber(1, "chinese")).toBe("一、");
  });
});

describe("formatScore", () => {
  it("2 → '2'", () => {
    expect(formatScore(2)).toBe("2");
  });

  it("2.5 → '2.5'", () => {
    expect(formatScore(2.5)).toBe("2.5");
  });
});

describe("sectionHeading", () => {
  it("(2, '解答题') === '三、解答题'", () => {
    expect(sectionHeading(2, "解答题")).toBe("三、解答题");
  });

  it("(0, '选择题') === '一、选择题'", () => {
    expect(sectionHeading(0, "选择题")).toBe("一、选择题");
  });
});

describe("sectionScoreDetail", () => {
  it("分值全相同：每小题 X 分", () => {
    expect(sectionScoreDetail([4, 4, 4])).toBe("（本大题共 3 小题，每小题 4 分，共 12 分）");
  });

  it("分值不同：只给总分", () => {
    expect(sectionScoreDetail([10, 12])).toBe("（本大题共 2 小题，共 22 分）");
  });

  it("0.5 精度不出现浮点噪声", () => {
    expect(sectionScoreDetail([2.5, 2.5])).toBe("（本大题共 2 小题，每小题 2.5 分，共 5 分）");
  });
});
