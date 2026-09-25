import { describe, expect, it } from "vitest";
import { normalizeQuestionNumber } from "./answer-number-matching";

describe("normalizeQuestionNumber", () => {
  it("去前导零", () => {
    expect(normalizeQuestionNumber("01")).toBe("1");
    expect(normalizeQuestionNumber("0012")).toBe("12");
  });

  it("全角数字转半角", () => {
    expect(normalizeQuestionNumber("０１")).toBe("1");
    expect(normalizeQuestionNumber("１２")).toBe("12");
  });

  it("去首尾空白（含全角空格 U+3000）", () => {
    expect(normalizeQuestionNumber(" 01 ")).toBe("1");
    expect(normalizeQuestionNumber("　")).toBe("");
  });

  it("空 / 纯空白 → 空串（与「没有题号」同义）", () => {
    expect(normalizeQuestionNumber("")).toBe("");
    expect(normalizeQuestionNumber("   ")).toBe("");
  });

  it("非法形状原样返回，不试图修好", () => {
    expect(normalizeQuestionNumber("5-1")).toBe("5-1");
    expect(normalizeQuestionNumber("１-２")).toBe("1-2"); // 数字照转，结构照旧
    expect(normalizeQuestionNumber("1.0")).toBe("1.0");
  });

  it("去前导零后为空则退回 \"0\"，不产生与空串混淆的结果", () => {
    expect(normalizeQuestionNumber("0")).toBe("0");
    expect(normalizeQuestionNumber("00")).toBe("0");
    expect(normalizeQuestionNumber("０")).toBe("0");
  });
});

// 奇偶校验：逐条抄自服务端权威实现自己的测试表
// backend/tests/unit/test_answer_matching.py::test_normalize_answer_number
// （该表就是服务端模块 normalize_answer_number 文档化的行为清单；此处无法 import Python，
// 只能把同一张表原样断言一遍，任一条分叉即失败）：
//
//   ("1", "1"),
//   ("01", "1"),      # 前导零——旧实现 String(number).trim() 精确相等时匹配不上
//   ("0012", "12"),
//   (" 01 ", "1"),    # 首尾空白 + 前导零
//   ("０１", "1"),     # 全角数字
//   ("１２", "12"),
//   ("0", "0"),       # 全零：去前导零后为空，退回 "0"
//   ("5-1", "5-1"),   # 非法题号原样返回
//   ("１-２", "1-2"),  # 全角数字照转，非法结构照旧原样
//   ("1.0", "1.0"),
//   ("", ""),
//   ("   ", ""),
//   (U+3000, ""),  # 全角空格也是纯空白
const SERVER_PARITY_TABLE: ReadonlyArray<readonly [raw: string, expected: string]> = [
  ["1", "1"],
  ["01", "1"],
  ["0012", "12"],
  [" 01 ", "1"],
  ["０１", "1"],
  ["１２", "12"],
  ["0", "0"],
  ["5-1", "5-1"],
  ["１-２", "1-2"],
  ["1.0", "1.0"],
  ["", ""],
  ["   ", ""],
  ["　", ""],
];

describe("与服务端 normalize_answer_number 的奇偶校验（同一张表）", () => {
  it.each(SERVER_PARITY_TABLE)("%j → %j", (raw, expected) => {
    expect(normalizeQuestionNumber(raw)).toBe(expected);
  });
});
