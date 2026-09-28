// 学生端解答题的公式符号面板（docs/rebuild/13 §4.5）：常用符号表 + 往文本框里插入符号的
// 纯字符串操作。渲染走 `@jianti/ui` 的 `MathText`（只认行内 `$...$`），这里只管符号本身
// 与插入后的文本/光标位置，不碰 DOM。13 Phase B 修了 M3（命令符号后补分隔空格）与 M4
// （`insertMathSymbol` 在公式外插入时自动包 `$…$`）。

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

/** 命令符号（`\alpha`/`\sin`/`\le`/`\times`…）：以字母结尾的控制序列，后面紧跟字母会拼成非法命令（M3）。 */
const COMMAND_TAIL = /\\[A-Za-z]+$/;

/** 插入用的片段：命令符号后补一个空格作分隔（KaTeX 忽略它），`\alpha` + `x` 不会拼成 `\alphax`。 */
function symbolText(sym: MathSymbol): string {
  return COMMAND_TAIL.test(sym.latex) ? `${sym.latex} ` : sym.latex;
}

function normalizeSelection(text: string, selStart: number, selEnd: number): { start: number; end: number } {
  const lo = Math.min(selStart, selEnd);
  const hi = Math.max(selStart, selEnd);
  const start = Math.max(0, Math.min(lo, text.length));
  const end = Math.max(start, Math.min(hi, text.length));
  return { start, end };
}

/**
 * 把符号插到 `[selStart, selEnd)` 处（`selStart === selEnd` 即单纯的光标位置），选区内的
 * 文字被替换掉。返回新文本与新光标位置（`cursorOffset` 未设置时落在插入片段末尾）。
 * 命令符号后自动补一个空格（M3），光标落在空格之后。
 */
export function insertSymbol(
  text: string,
  selStart: number,
  selEnd: number,
  sym: MathSymbol,
): { text: string; caret: number } {
  const { start, end } = normalizeSelection(text, selStart, selEnd);
  const piece = symbolText(sym);
  const nextText = text.slice(0, start) + piece + text.slice(end);
  const caret = start + (sym.cursorOffset ?? piece.length);
  return { text: nextText, caret };
}

/**
 * 光标（`pos`）是否落在一对行内 `$…$` 之间：数它前面未转义的 `$` 个数，奇数即在公式里。
 * 与 `@jianti/ui` 的 `MathText` 同一口径（只认行内 `$...$`，不认 `$$`）。
 */
export function isInsideInlineMath(text: string, pos: number): boolean {
  let count = 0;
  const limit = Math.max(0, Math.min(pos, text.length));
  for (let i = 0; i < limit; i += 1) {
    if (text[i] === "$" && text[i - 1] !== "\\") count += 1;
  }
  return count % 2 === 1;
}

/**
 * 作答框用的插入（M4）：`MathText` 只把 `$…$` 里的内容当公式渲染，所以光标不在公式里时，
 * 把符号包成 `$符号$` 插进去、光标停在公式内部（有 `cursorOffset` 时停在第一个占位括号里），
 * 学生接着打的字仍在同一段公式里；已经在 `$…$` 之间就照 `insertSymbol` 原样插。
 */
export function insertMathSymbol(
  text: string,
  selStart: number,
  selEnd: number,
  sym: MathSymbol,
): { text: string; caret: number } {
  const { start, end } = normalizeSelection(text, selStart, selEnd);
  if (isInsideInlineMath(text, start)) return insertSymbol(text, start, end, sym);
  const piece = symbolText(sym);
  const nextText = `${text.slice(0, start)}$${piece}$${text.slice(end)}`;
  const caret = start + 1 + (sym.cursorOffset ?? piece.length);
  return { text: nextText, caret };
}
