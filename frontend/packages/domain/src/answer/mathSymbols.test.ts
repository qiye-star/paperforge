import { describe, expect, it } from "vitest";

import { insertSymbol, MATH_SYMBOLS, type MathSymbol } from "./mathSymbols";

function symbolByLabel(label: string): MathSymbol {
  const sym = MATH_SYMBOLS.find((s) => s.label === label);
  if (!sym) throw new Error(`未找到符号：${label}`);
  return sym;
}

describe("MATH_SYMBOLS", () => {
  it("覆盖 brief 列出的每一类", () => {
    const groups = new Set(MATH_SYMBOLS.map((s) => s.group));
    expect(groups).toEqual(new Set(["结构", "运算", "希腊字母", "三角函数", "关系"]));
    expect(MATH_SYMBOLS.map((s) => s.label)).toEqual(
      expect.arrayContaining(["分数", "根号", "n 次根", "上标", "下标", "α", "β", "γ", "θ", "π", "sin", "cos", "tan", "±", "×", "÷", "·"]),
    );
  });
});

describe("insertSymbol", () => {
  it("分数：插在选区处、光标落在第一对花括号里、替换选中文字", () => {
    const frac = symbolByLabel("分数");
    // "a+b" 里选中 "+"（[1,2)），插入分数后应替换掉它。
    const result = insertSymbol("a+b", 1, 2, frac);

    expect(result.text).toBe("a\\frac{}{}b");
    // 光标恰好落在第一对花括号 { 和 } 之间。
    expect(result.text[result.caret - 1]).toBe("{");
    expect(result.text[result.caret]).toBe("}");
  });

  it("根号：光标落在花括号里", () => {
    const sqrt = symbolByLabel("根号");
    const result = insertSymbol("", 0, 0, sqrt);

    expect(result.text).toBe("\\sqrt{}");
    expect(result.text[result.caret - 1]).toBe("{");
    expect(result.text[result.caret]).toBe("}");
  });

  it("n 次根：光标落在方括号里（次数占位符）", () => {
    const nthRoot = symbolByLabel("n 次根");
    const result = insertSymbol("", 0, 0, nthRoot);

    expect(result.text).toBe("\\sqrt[]{}");
    expect(result.text[result.caret - 1]).toBe("[");
    expect(result.text[result.caret]).toBe("]");
  });

  it("上标：光标落在花括号里", () => {
    const sup = symbolByLabel("上标");
    const result = insertSymbol("x", 1, 1, sup);

    expect(result.text).toBe("x^{}");
    expect(result.text[result.caret - 1]).toBe("{");
    expect(result.text[result.caret]).toBe("}");
  });

  it("下标：光标落在花括号里", () => {
    const sub = symbolByLabel("下标");
    const result = insertSymbol("x", 1, 1, sub);

    expect(result.text).toBe("x_{}");
    expect(result.text[result.caret - 1]).toBe("{");
    expect(result.text[result.caret]).toBe("}");
  });

  it("空选区（纯光标位置）在原位插入，不吃掉任何文字", () => {
    const pi = symbolByLabel("π");
    const result = insertSymbol("r=", 2, 2, pi);

    expect(result.text).toBe("r=\\pi");
    expect(result.caret).toBe(result.text.length);
  });

  it("没有 cursorOffset 的符号：光标落在插入片段末尾", () => {
    const times = symbolByLabel("×");
    const result = insertSymbol("2 3", 2, 2, times);

    expect(result.text).toBe("2 \\times3");
    expect(result.caret).toBe(2 + times.latex.length);
  });

  it("selStart 与 selEnd 反过来传也能正确处理（反向选区）", () => {
    const frac = symbolByLabel("分数");
    const result = insertSymbol("a+b", 2, 1, frac);

    expect(result.text).toBe("a\\frac{}{}b");
  });
});
