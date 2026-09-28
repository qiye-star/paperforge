// 学生端解答题的公式符号面板（docs/rebuild/13 §4.5）：常用符号表 + 往文本框里插入符号的
// 纯字符串操作。渲染走 `@jianti/ui` 的 `MathText`（只认行内 `$...$`），这里只管符号本身
// 与插入后的文本/光标位置，不碰 DOM。

export interface MathSymbol {
  /** 面板按钮上显示的文字。 */
  label: string;
  /** 插入到文本里的 LaTeX 片段。 */
  latex: string;
  /**
   * 插入后光标相对插入起点的偏移量；省略时光标落在插入片段末尾（`latex.length`）。
   * 结构类符号（分数、根号、上下标）用它把光标停在占位花括号里，方便直接输入内容。
   */
  cursorOffset?: number;
  group: "结构" | "运算" | "希腊字母" | "三角函数" | "关系";
}

export const MATH_SYMBOLS: readonly MathSymbol[] = [
  // 结构：cursorOffset 指向第一对花括号（或方括号）内部，光标停在占位符里。
  { label: "分数", latex: "\\frac{}{}", cursorOffset: 6, group: "结构" },
  { label: "根号", latex: "\\sqrt{}", cursorOffset: 6, group: "结构" },
  { label: "n 次根", latex: "\\sqrt[]{}", cursorOffset: 6, group: "结构" },
  { label: "上标", latex: "^{}", cursorOffset: 2, group: "结构" },
  { label: "下标", latex: "_{}", cursorOffset: 2, group: "结构" },

  // 希腊字母
  { label: "α", latex: "\\alpha", group: "希腊字母" },
  { label: "β", latex: "\\beta", group: "希腊字母" },
  { label: "γ", latex: "\\gamma", group: "希腊字母" },
  { label: "θ", latex: "\\theta", group: "希腊字母" },
  { label: "π", latex: "\\pi", group: "希腊字母" },

  // 三角函数
  { label: "sin", latex: "\\sin", group: "三角函数" },
  { label: "cos", latex: "\\cos", group: "三角函数" },
  { label: "tan", latex: "\\tan", group: "三角函数" },

  // 关系
  { label: "≤", latex: "\\le", group: "关系" },
  { label: "≥", latex: "\\ge", group: "关系" },
  { label: "≠", latex: "\\ne", group: "关系" },
  { label: "≈", latex: "\\approx", group: "关系" },

  // 运算
  { label: "±", latex: "\\pm", group: "运算" },
  { label: "×", latex: "\\times", group: "运算" },
  { label: "÷", latex: "\\div", group: "运算" },
  { label: "·", latex: "\\cdot", group: "运算" },
];

/**
 * 把符号插到 `[selStart, selEnd)` 处（`selStart === selEnd` 即单纯的光标位置），选区内的
 * 文字被替换掉。返回新文本与新光标位置（`cursorOffset` 未设置时落在插入片段末尾）。
 */
export function insertSymbol(
  text: string,
  selStart: number,
  selEnd: number,
  sym: MathSymbol,
): { text: string; caret: number } {
  const start = Math.max(0, Math.min(selStart, selEnd));
  const end = Math.max(start, Math.max(selStart, selEnd));
  const before = text.slice(0, start);
  const after = text.slice(end);
  const nextText = before + sym.latex + after;
  const caret = start + (sym.cursorOffset ?? sym.latex.length);
  return { text: nextText, caret };
}
