/**
 * 题号/选项/答案/分值切分——docs/rebuild/08b §3.3/§3.4。输入是 `readingOrder.ts` 重建好
 * 的整卷阅读顺序文本（按行、`\n` 分隔）与 `parseSections.ts` 识别出的节列表，按节切分
 * 文字范围后，在每一节内部识别题号锚点、把两个锚点之间的内容再切成题干/选项/分值/
 * 答案/解析。
 *
 * ## 答案回抽是本模块最容易漏掉的一步
 *
 * 实测「正确答案:」后面在文字层经常是空的——答案是图形标注（打勾/画圈），文字层唯一
 * 留下的痕迹是解析文字里的「故此题选A」这类句式。§3.4 的 `ANSWER_PATTERNS` 就是为了
 * 从解析文字里正则回抽出这个信号；回抽出的答案标记 `answerSource: "inferred"`，
 * 直接读到的文字答案标记 `"original"`，两者在交叉校验里权重不同（回抽的更不可信）。
 *
 * ## 10d：题目框（`spans`）与解析诊断（`diagnostics`）
 *
 * docs/rebuild/10d §1.1：每道题按页、按「题面 / 答案区」两段给出 0-100 百分比框，供审核台画框、
 * 落 `question_regions`（`source = auto_text`）；另外扫出两类「可能漏题」的信号给漏题检查条。
 * 两者都只在调用方提供 `lineSpans` 时才有位置——`parseQuestionsDetailed()` 返回题目 + 材料 + 诊断，
 * `parseQuestions()` 仍只返回题目（签名不变）。框的算法见 `regionBoxes.ts` 与 `computePartSpans`，诊断见
 * `collectSectionDiagnostics`。
 *
 * ## 10d：材料题（`materials`）
 *
 * docs/rebuild/10d §三：阅读材料不再整段丢弃（节首）、也不再粘进上一题的解析（两题之间），而是切出来单独
 * 成为一则材料，带上成员题号。三种来源（`leading`/`instruction`/`between`）与判定规则见 `materials.ts`，
 * 编排见 `detectMaterials`。
 */

import type { PercentBox } from "./extractImages.ts";
import {
  findLayoutMaterialStart,
  inferMaterialMembers,
  isSubstantialMaterial,
  paragraphStartOf,
  parseInstructionMembers,
  type MaterialOrigin,
} from "./materials.ts";
import type { ParsedSection } from "./parseSections";
import { LOOSE_QUESTION_ANCHOR_RE, QUESTION_ANCHOR_RE } from "./questionAnchors.ts";
import type { PositionedLine } from "./readingOrder.ts";
import { boxForLines, extendToNextBlocks, round3, type BlockPart } from "./regionBoxes.ts";

export type AnswerSource = "original" | "inferred";

/** 与后端 `jianti_domains.enums.QuestionType` 取值逐字对齐——旧系统 `lib/types.ts:13`
 * 的四个题型。 */
export type QuestionType = "single" | "multiple" | "fill" | "answer";

export interface ParsedOption {
  key: string;
  content: string;
}

/** 一道题在页面上占据的范围——08b 第二阶段：`associateImages.ts` 用它把
 * `extractImages.ts`/`groupOptions.ts` 的图片按坐标归属到题目（08b 文档 §4.5：图片
 * y 坐标落在哪两个题号锚点之间就归哪道题）。`yStart`/`yEnd` 是 0-100 百分比坐标
 * （原点左上），与 `LineSpan` 同一套坐标系。`lineSpans` 未提供时恒为 `null`——
 * 旧调用方/既有测试不受影响，见 `parseQuestions()` 的参数说明。 */
export interface QuestionSpan {
  pageNumberStart: number;
  yStart: number;
  pageNumberEnd: number;
  yEnd: number;
}

/** 题面（题干 + 选项）/ 答案区（正确答案 + 答案解析）——10d §1.1。 */
export type QuestionPart = "question" | "answer";

/** 一道题在某一页上某一段的框——10d §1.1 的 `questions[*].spans[*]`。`bbox` 是 0-100 百分比、
 * 原点左上（与 `extractImages.ts::PercentBox`/后端 `question_regions.bbox` 同一坐标系）。同一道题
 * 每个 (pageNumber, part) 至多一条，跨页题每页一条，按阅读顺序排列（先题面各页，再答案区各页）。 */
export interface QuestionPartSpan {
  pageNumber: number;
  part: QuestionPart;
  bbox: PercentBox;
}

/** 10e：一行**原始**文字的页码与上下沿（`LineSpan` 的 `yTop`/`yBottom`，08b 时代没有行高的夹具退回基线 `y`）。
 * 图片分区（`imageZones.ts`）只拿它比较，不拿延伸过、并过图的题框——那会拿图自己去证明图属于谁。 */
export interface LineBand {
  pageNumber: number;
  top: number;
  bottom: number;
}

/** 10e：一道题的原始文字行布局，`parseQuestionsDetailed` 按题给出（与 `questions` 一一对应）。 */
export interface QuestionLineLayout {
  /** 题号锚点那一行；调用方没提供 `lineSpans` 时为 `null`。 */
  anchor: LineBand | null;
  /** 本题全部非空行，阅读顺序（前导行 → 锚点行 → 其余行）；`part` 与 `spans` 同一口径（答案区从第一处答案
   * 标签起，没有答案标签时退到第一处解析标签）。没有 `lineSpans` 时为空数组。 */
  lines: { band: LineBand; part: QuestionPart }[];
}

export interface ParsedQuestion {
  sectionLabel: string;
  number: string;
  type: QuestionType;
  stem: string;
  options: ParsedOption[];
  answer: string;
  analysis: string;
  score: number | null;
  pageNumber: number;
  answerSource: AnswerSource | null;
  span: QuestionSpan | null;
  /** 10d：按页、按段的精确框。`lineSpans` 未提供时恒为空数组。 */
  spans: QuestionPartSpan[];
}

/** 10d §1.1 的两类解析诊断：
 * - `swallowed_question`：一个题块里「正确答案:」/「【答案】」出现 ≥ 2 次——被吞掉的题把自己的答案
 *   标签带进了上一题；
 * - `unrecognized_anchor`：行首形似题号（`LOOSE_QUESTION_ANCHOR_RE`）却不满足 `QUESTION_ANCHOR_RE`，
 *   且不在答案/解析区里。 */
export type ParseDiagnosticKind = "swallowed_question" | "unrecognized_anchor";

export interface ParseDiagnostic {
  kind: ParseDiagnosticKind;
  sectionLabel: string;
  /** 所在题块的题号（swallowed）/ 行首形似的题号（unrecognized）。 */
  number: string | null;
  pageNumber: number;
  /** 触发诊断那一行的行顶（0-100）；调用方没提供 `lineSpans` 时为 0（只有页码可用）。 */
  y: number;
  /** 触发诊断的那一行原文，去掉首尾空白后截断到 `DIAGNOSTIC_TEXT_MAX_CHARS` 个字。 */
  text: string;
}

/** 一则阅读材料——10d §三的 `textParseResult.materials[*]`。 */
export interface ParsedMaterial {
  /** `s{节序号}-m{节内第几则}`，如 `s2-m1`。 */
  materialKey: string;
  sectionLabel: string;
  /** 材料正文（行与行直接相连，与题干同一口径）。`instruction` 不含说明行本身——说明后面没有文字
   * （材料是一张图，如 2022答案 的泰国节日表格、蝴蝶展海报）时为空串。 */
  content: string;
  /** 材料第一行所在页。 */
  pageNumber: number;
  /** 逐页的框，`part` 恒为 `"question"`；`instruction` 的框包含说明行。 */
  spans: QuestionPartSpan[];
  /** 成员题号，按出现顺序。`instruction` 取说明给出的范围；另两种见 `materials.ts::sharesMaterialContent`。 */
  memberNumbers: string[];
  origin: MaterialOrigin;
  /** 与 `ParsedQuestion.span` 同义（起止行的基线位置）；`associateImages` 用它把材料范围里的图片归给
   * 材料、不再归给上一题。 */
  span: QuestionSpan | null;
  /** 这则材料之后第一道题在 `questions` 里的下标（后面没有题时为 `questions.length`）——把题目与材料
   * 合并成阅读顺序时用。 */
  insertBefore: number;
}

export interface ParseQuestionsResult {
  questions: ParsedQuestion[];
  materials: ParsedMaterial[];
  diagnostics: ParseDiagnostic[];
  /** 10e：与 `questions` 一一对应的原始文字行布局（图片分区用，见 `imageZones.ts`）。 */
  layouts: QuestionLineLayout[];
}

/** 08b 文档没有给出题型判定规则——文字层解析本身分不清"填空"和"解答"（两者都没有
 * 选项，区别在语义），只能可靠地区分"有没有选项"。有选项时，用答案里的字母去重数量
 * 判断单选/多选（这一步只有在答案已知——直接读到或从解析回抽出来——时才有意义；
 * 答案未知时默认单选，与后端 `normalize.py::_resolve_type` 对不认识的类型值退化成
 * `ANSWER` 是同一种"数据不足时选一个安全默认值"的做法，不是巧合）。没有选项时统一归为
 * `"answer"`——`crossvalidate.py::_compare_answer` 对非选择题走归一化文本比较，这是
 * 唯一不需要额外语义判断就能正确处理"填空"与"解答"两种情形的落点。
 */
function inferQuestionType(options: readonly ParsedOption[], answer: string): QuestionType {
  if (options.length === 0) return "answer";
  const distinctLetters = new Set(answer.toUpperCase().match(/[A-H]/g) ?? []);
  return distinctLetters.size >= 2 ? "multiple" : "single";
}

/** 一页在拼接后的整卷文本里的起始字符偏移量——多页文本按页码顺序拼接时，调用方
 * （通常是把 `readingOrder.ts` 逐页的输出用换行拼起来的那一层）记录下每页的起点，
 * 供 `parseQuestions` 反查一道题最终落在哪一页（后端 `ParsedQuestion.page_number`
 * 是必填字段，不能空着）。 */
export interface PageBreak {
  pageNumber: number;
  startOffset: number;
}

/** 只有一页、从未告知分页信息时的默认值——全部内容都算作第 1 页，与"整份文档就是
 * 一页"的合理默认一致。 */
const SINGLE_PAGE_BREAKS: readonly PageBreak[] = [{ pageNumber: 1, startOffset: 0 }];

function pageNumberForOffset(pageBreaks: readonly PageBreak[], offset: number): number {
  let current = pageBreaks[0]?.pageNumber ?? 1;
  for (const pageBreak of pageBreaks) {
    if (pageBreak.startOffset <= offset) current = pageBreak.pageNumber;
    else break;
  }
  return current;
}

/** 一条重建好的阅读顺序行、在**整卷拼接文本**里的绝对偏移量范围与页面位置——08b
 * 第二阶段：由调用方把 `readingOrder.ts::reconstructReadingOrderDetailed()` 逐页的
 * `PositionedLine[]` 换算成绝对偏移量后拼成这个数组（换算方式与 `PageBreak` 的
 * "每页起点累加"是同一套约定，见 `run-path-a.ts` 的实际构造代码）。`y`/`xStart`/
 * `xEnd` 是 0-100 百分比坐标（原点左上），与 `readingOrder.ts::PositionedLine`/
 * `extractImages.ts::PercentBox` 同一套坐标系——`associateImages.ts` 要拿 `QuestionSpan`
 * 跟图片坐标直接比较，两者必须落在同一套坐标系里（见 `coords.ts` 模块说明）。 */
export interface LineSpan {
  pageNumber: number;
  startOffset: number;
  endOffset: number;
  y: number;
  xStart: number;
  xEnd: number;
  /** 10d：字形上沿 / 下沿（0-100，`yTop < yBottom`，见 `readingOrder.ts::PositionedLine`）。
   * 可选——08b 时代构造的 `LineSpan`（测试夹具等）没有它们，题目框退回用基线 `y`。 */
  yTop?: number;
  yBottom?: number;
  /** 10d：所在栏的左右边界（0-100）。缺省视为单栏 0/100。 */
  columnXStart?: number;
  columnXEnd?: number;
}

/**
 * 一页的 `PositionedLine[]` → 整卷绝对偏移量的 `LineSpan[]`——`pageStartOffset` 是这一页在整卷
 * 拼接文本里的起点（与 `PageBreak.startOffset` 同一个值）。教师端 `buildTextParseResult.ts` 与
 * `scripts/run-path-a.ts` 都走这一个函数，保证浏览器上送的与基准脚本产出的位置字段逐个相同。
 */
export function lineSpansForPage(
  pageNumber: number,
  pageStartOffset: number,
  lines: readonly PositionedLine[],
): LineSpan[] {
  return lines.map((line) => ({
    pageNumber,
    startOffset: pageStartOffset + line.startOffset,
    endOffset: pageStartOffset + line.startOffset + line.text.length,
    y: line.y,
    xStart: line.xStart,
    xEnd: line.xEnd,
    yTop: line.yTop,
    yBottom: line.yBottom,
    columnXStart: line.columnXStart,
    columnXEnd: line.columnXEnd,
  }));
}

/** 找到覆盖某个绝对偏移量的行——`lineSpans` 按 `startOffset` 升序排列（调用方保证，
 * 与 `PageBreak[]`/`pageBreaks` 的既有约定一致）。找不到（`lineSpans` 为空，或偏移量
 * 落在最后一行之后——理论上不该发生）时返回 `null`，调用方据此把整道题的 `span`
 * 置空，不伪造一个可能误导的位置。 */
function findLineSpan(lineSpans: readonly LineSpan[], offset: number): LineSpan | null {
  let found: LineSpan | null = null;
  for (const span of lineSpans) {
    if (span.startOffset <= offset) found = span;
    else break;
  }
  return found;
}

/** 与 `findLineSpan` 同一个前提（按 `startOffset` 升序），但只认**真正包含**这个偏移量的行
 * （`startOffset <= offset <= endOffset`），二分查找。10d 的框与诊断逐行查位置，用它而不用
 * `findLineSpan`：空页在整卷文本里是一行空串、没有对应的 `LineSpan`，`findLineSpan` 会把它
 * 错认成上一页最后一行。 */
function lineSpanAt(lineSpans: readonly LineSpan[], offset: number): LineSpan | null {
  let lo = 0;
  let hi = lineSpans.length - 1;
  let found: LineSpan | null = null;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const span = lineSpans[mid];
    if (!span) break;
    if (span.startOffset <= offset) {
      found = span;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return found && offset <= found.endOffset ? found : null;
}

/** 选项锚点：字母 A-H + 分隔符（半角/顿号/全角句号）——不要求独占一行，也不要求
 * 前面是行首或空白。实测多个选项经常挤在同一行且中间**没有任何空格**，例如
 * 「A. rootsB. seedsC. flowersD. leaves」（2020/2023答案.pdf 实测超过 100 处，
 * 英语词汇单选题的典型排版）——早期版本要求锚点前必须是行首或空白，这类真实数据
 * 会导致 B/C/D 完全识别不出来，整题的选项从 4 个变成 1 个杂糅了全部内容的假选项。
 * 去掉这条前置约束后，靠 `splitLineIntoOptionSegments` 里的"相邻锚点之间必须有
 * 实质内容"这条新校验来挡住另一类真实反例：`A、B、C、D` 这种纯字母枚举（常见于
 * 几何点位/座位编号命名，如「已经坐了A、B、C、D四个人」——2022/2024答案.pdf 实测），
 * 这类枚举里相邻字母之间没有任何内容，据此可靠地跟真选项区分开，不能靠"是否有
 * 前置空白"这个已经被证明不成立的信号。 */
const OPTION_INLINE_RE = /([A-H])[.、．]\s*/g;

/** 锚点前紧挨着一个拉丁字母（中间至多隔一个空格）——断词碎片的形状，见 `isFakeOptionAnchor`。 */
const WORD_FRAGMENT_BEFORE_RE = /[A-Za-z] ?$/;

/** 按字母顺序的下一个选项字母；还没有任何选项时是 A。 */
function nextOptionKey(key: string | null): string {
  return key ? String.fromCharCode(key.charCodeAt(0) + 1) : "A";
}

/**
 * 文字层断词造成的假选项（10d 计划阶段 5）：原文单词的末尾字母被拆成了一个独立的大写字母 + 句点，
 * 看起来像选项锚点。2023答案 实测：第 8 页第 22 题「③To make some foo D.④To protect their grapes.」
 * （food.）、第 11 页第 29 题「A. nee D.B. want.C. press gently.D. punch har D.」（need. / hard.）。
 *
 * 判定：锚点前紧挨着拉丁字母（中间至多一个空格）**并且**不是按字母顺序该出现的下一个选项（也不是重新从
 * A 开始）。两个条件缺一不可——只看「前面是字母」会误杀真实的粘连选项「A. rootsB. seedsC. flowers」
 * （2020/2023答案 实测 50 多处，B/C/D 前面恰好都是字母、但顺序正确）；只看顺序又会误杀页边被剔掉一个
 * 选项的真题（2021答案 第 21 题只剩 A/C/D，C 在行首、前面没有字母）。
 */
function isFakeOptionAnchor(line: string, index: number, key: string, expected: string): boolean {
  if (key === expected || key === "A") return false;
  return WORD_FRAGMENT_BEFORE_RE.test(line.slice(0, index));
}

interface LineSegment {
  optionKey: string | null;
  text: string;
}

/** 把一行按选项锚点切成若干段：锚点之前的剩余文字（可能为空）是一段，之后每个锚点
 * 各开一段，段的内容延伸到下一个锚点（或行尾）为止。没有任何锚点时整行是唯一一段。
 *
 * 相邻两个候选锚点之间如果没有任何实质内容（如「A、B、C、D」这类纯字母枚举，见
 * `OPTION_INLINE_RE` 的说明），整行的锚点识别全部作废、退化成没有锚点的单一段——
 * 真正的选项列表里，每个选项字母后面必须跟着这个选项自己的内容，不可能出现两个
 * 字母紧挨着、中间什么都没有的情况。
 *
 * `lastKey` 是本题块到这一行为止最后一个选项字母（还没有选项时为 `null`），用来排除断词造成的假选项
 * （`isFakeOptionAnchor`）——被排除的候选不算锚点，它的文字留在前一段里。 */
function splitLineIntoOptionSegments(line: string, lastKey: string | null): LineSegment[] {
  const matches: { key: string; start: number; contentStart: number }[] = [];
  const re = new RegExp(OPTION_INLINE_RE);
  let match: RegExpExecArray | null;
  let expected = nextOptionKey(lastKey);
  while ((match = re.exec(line)) !== null) {
    const key = match[1];
    if (!key || isFakeOptionAnchor(line, match.index, key, expected)) continue;
    matches.push({ key, start: match.index, contentStart: re.lastIndex });
    expected = nextOptionKey(key);
  }
  if (matches.length === 0) return [{ optionKey: null, text: line }];

  for (let i = 0; i < matches.length - 1; i++) {
    const current = matches[i];
    const next = matches[i + 1];
    if (current && next && next.start <= current.contentStart) {
      return [{ optionKey: null, text: line }];
    }
  }

  const segments: LineSegment[] = [];
  const first = matches[0];
  if (first && first.start > 0) {
    segments.push({ optionKey: null, text: line.slice(0, first.start) });
  }
  for (let i = 0; i < matches.length; i++) {
    const current = matches[i];
    if (!current) continue;
    const next = matches[i + 1];
    segments.push({ optionKey: current.key, text: line.slice(current.contentStart, next?.start ?? line.length) });
  }
  return segments;
}

/** 分值可以是小数——2023答案.pdf 英语部分实测「分值0.5分」；只认整数时它不但抽不出分值，还整段留在题干里。 */
const SCORE_RE = /分值\s*(\d+(?:\.\d+)?)\s*分/;
/** 答案标签有两种实测写法：「正确答案:」（2020-2023 卷）与「【答案】」（2024 卷）。 */
const ANSWER_LABEL_RE = /正确答案[:：]|【答案】/;
/** 解析标签同样两种写法：「答案解析:」与「【解析】」（同上，2024 卷）。 */
const ANALYSIS_LABEL_RE = /答案解析[:：]|【解析】/;
/** 行首的「答案：X」「答案:X」——2024答案 语文部分实测（「答案：C 选项」「答案：C 项解析：本题考查病句修改…」）。
 * 只认行首：句中的「…的答案：…」是解析正文；「答案解析：」不命中（「答案」后面紧跟的是「解析」，不是冒号）。 */
const LINE_START_ANSWER_LABEL_RE = /^\s*答案\s*[:\uFF1A]/;
/** 行首单独的「解析：」（同上，「解析：ABD 词性和结构匹配一致…」）；紧跟在答案后面、同一行里的「解析：」
 * （「答案：C 项解析：…」）也算，见 `splitLabeledSegments`。 */
const LINE_START_ANALYSIS_LABEL_RE = /^\s*解析\s*[:\uFF1A]/;
const INLINE_ANALYSIS_LABEL_RE = /解析\s*[:\uFF1A]/;

type LabelKind = "answer" | "analysis";

interface LabeledSegment {
  /** `null`：标签之前的文字，按当前阶段处理。 */
  kind: LabelKind | null;
  text: string;
}

/**
 * 一行按答案 / 解析标签切段——同一行可能同时带两种标签（2024答案 数学部分第 2 题「【答案】C【解析】根据效率比
 * 设份数…」，顺序也可能反过来），每个标签各开一段，内容延伸到下一个标签或行尾。认的标签：`ANSWER_LABEL_RE`、
 * `ANALYSIS_LABEL_RE`（行内任意位置）、行首的「答案：」（`allowLineStartAnswer` 为假时不认——已经在解析区里时，
 * 一行以「答案：」开头更可能是解析句子折行，不能把后半截解析挪进答案）、行首的「解析：」，以及答案段里的
 * 「解析：」。没有任何标签时整行是唯一一段。
 */
function splitLabeledSegments(line: string, allowLineStartAnswer: boolean): LabeledSegment[] {
  const marks: { start: number; end: number; kind: LabelKind }[] = [];
  const collect = (re: RegExp, kind: LabelKind) => {
    for (const match of line.matchAll(re)) marks.push({ start: match.index, end: match.index + match[0].length, kind });
  };
  collect(new RegExp(ANSWER_LABEL_RE.source, "g"), "answer");
  collect(new RegExp(ANALYSIS_LABEL_RE.source, "g"), "analysis");
  const lineStartAnswer = allowLineStartAnswer ? LINE_START_ANSWER_LABEL_RE.exec(line) : null;
  if (lineStartAnswer) marks.push({ start: 0, end: lineStartAnswer[0].length, kind: "answer" });
  const lineStartAnalysis = LINE_START_ANALYSIS_LABEL_RE.exec(line);
  if (lineStartAnalysis) marks.push({ start: 0, end: lineStartAnalysis[0].length, kind: "analysis" });
  if (marks.length === 0) return [{ kind: null, text: line }];

  marks.sort((a, b) => a.start - b.start);
  const kept: typeof marks = [];
  for (const mark of marks) {
    const last = kept.at(-1);
    if (!last || mark.start >= last.end) kept.push(mark);
  }
  const segments: LabeledSegment[] = [];
  const first = kept[0];
  if (first && first.start > 0) segments.push({ kind: null, text: line.slice(0, first.start) });
  kept.forEach((mark, index) => {
    segments.push({ kind: mark.kind, text: line.slice(mark.end, kept[index + 1]?.start ?? line.length) });
  });
  return segments.flatMap((segment) => {
    if (segment.kind !== "answer") return [segment];
    const inline = INLINE_ANALYSIS_LABEL_RE.exec(segment.text);
    if (!inline) return [segment];
    return [
      { kind: "answer", text: segment.text.slice(0, inline.index) },
      { kind: "analysis", text: segment.text.slice(inline.index + inline[0].length) },
    ];
  });
}

/** 一行里有没有答案标签 / 解析标签（口径同 `splitLabeledSegments`）。 */
function labelKindsOf(line: string, allowLineStartAnswer = true): { answer: boolean; analysis: boolean } {
  const kinds = splitLabeledSegments(line, allowLineStartAnswer).map((segment) => segment.kind);
  return { answer: kinds.includes("answer"), analysis: kinds.includes("analysis") };
}

/** 答案回抽正则，按优先级依次尝试，命中即止（08b 文档 §3.4，逐条照抄）。 */
const ANSWER_INFERENCE_PATTERNS: readonly RegExp[] = [
  /故此题选\s*([A-H]+)/,
  /此题选\s*([A-H]+)\s*正确/,
  /此题选\s*([A-H]+)/,
  /答案为\s*([A-H]+)/,
  /应该?选\s*([A-H]+)/,
];

function inferAnswerFromAnalysis(analysis: string): string | null {
  for (const pattern of ANSWER_INFERENCE_PATTERNS) {
    const match = pattern.exec(analysis);
    if (match?.[1]) return match[1];
  }
  return null;
}

/** 解析开头直接写答案：「答案解析：B。2024 年夏季奥运会…」「答案解析：AD。下面哪些…」（2024答案 英语部分实测，
 * 这份卷没有「正确答案」/「【答案】」行）。1~4 个选项字母，后面紧跟「。」「.」「．」「，」或空白。 */
const LEADING_ANSWER_RE = /^\s*([A-H]{1,4})[\u3002.\uFF0E\uFF0C\s]/;

/**
 * `ANSWER_INFERENCE_PATTERNS` 之后优先级最低的一条回抽：解析开头的选项字母。题目有选项时，字母必须全是
 * 本题的选项字母，否则不认（「A.孟子，战国中期…B.《史记》…」这种逐项点评的解析开头也是「A.」，但那时
 * 本题一般有「正确答案」行、根本走不到这里）。
 */
function leadingAnswerLetters(analysis: string, options: readonly ParsedOption[]): string | null {
  const letters = LEADING_ANSWER_RE.exec(analysis)?.[1];
  if (!letters) return null;
  if (options.length > 0) {
    const keys = new Set(options.map((option) => option.key));
    if (![...letters].every((letter) => keys.has(letter))) return null;
  }
  return letters;
}

/** `part` 里的每个字母都在 `whole` 里，且 `whole` 更多——多选题的解析只点到了其中一个选项。 */
function isStrictLetterSubset(part: string, whole: string): boolean {
  return part.length < whole.length && [...part].every((letter) => whole.includes(letter));
}

/** 题块里的一行原文（题号锚点行保留锚点本身）及其在整卷拼接文本里的绝对偏移量。 */
interface SourceLine {
  text: string;
  offset: number;
}

interface QuestionBlock {
  number: string;
  /** 排在题号锚点**之前**、但属于这道题的行——上一题解析之后、版式上明显另起一段、又短到不成材料的
   * 文字（2022答案 第 14 题前的四行小诗、2023答案 第 2 节第 3 题前的划线句），见 `detectMaterials`。 */
  leadLines: SourceLine[];
  /** 题号锚点那一行削掉锚点之后剩下的内容（可能为空串）——题干紧接在 `leadLines` 之后。 */
  anchorRest: string;
  /** 本题块的全部原文行，第 0 行是锚点行本身。10d 起，被切成材料的尾巴不在这里（见 `detectMaterials`）。 */
  sourceLines: SourceLine[];
  /** 题号锚点所在行、在整卷拼接文本里的绝对字符偏移量——用来反查页码。 */
  startOffset: number;
  /** 这道题结束的位置（下一道题的 `startOffset`、切出去的材料的起点，或本节末尾）——08b 第二阶段用它
   * 反查这道题最后一行落在哪个 `LineSpan`，计算 `QuestionSpan.pageNumberEnd`/`yEnd`。 */
  endOffset: number;
}

/** 按题号锚点把一节的正文切成若干块——每块从一个题号锚点开始，到下一个锚点（或节末）为止。第一个锚点
 * 之前的行（节标题、节首材料）作为 `preamble` 原样带出去，由 `detectMaterials` 决定是不是材料。 */
function splitIntoBlocks(
  lines: readonly SourceLine[],
  sectionEndOffset: number,
): { preamble: SourceLine[]; blocks: QuestionBlock[] } {
  const preamble: SourceLine[] = [];
  const blocks: QuestionBlock[] = [];
  for (const line of lines) {
    const anchor = QUESTION_ANCHOR_RE.exec(line.text);
    if (anchor?.[1]) {
      const previous = blocks.at(-1);
      if (previous) previous.endOffset = line.offset;
      blocks.push({
        number: anchor[1],
        leadLines: [],
        anchorRest: line.text.slice(anchor[0].length),
        sourceLines: [line],
        startOffset: line.offset,
        endOffset: sectionEndOffset,
      });
      continue;
    }
    const current = blocks.at(-1);
    if (current) current.sourceLines.push(line);
    else preamble.push(line);
  }
  return { preamble, blocks };
}

/** 题块 → 切题干/选项/答案/解析用的行（前导行在最前；锚点行换成削掉锚点后的剩余部分，空了就不要）。 */
function blockTextLines(block: QuestionBlock): string[] {
  const lead = block.leadLines.map((line) => line.text);
  const rest = block.sourceLines.slice(1).map((line) => line.text);
  return block.anchorRest.length > 0 ? [...lead, block.anchorRest, ...rest] : [...lead, ...rest];
}

function isLabelLine(text: string): boolean {
  const kinds = labelKindsOf(text);
  return kinds.answer || kinds.analysis;
}

/** 把一道题的行数组切成题干 / 选项 / 答案区 / 解析区四段——选项锚点、「正确答案:」
 * 各自是一次阶段切换，前一阶段到此为止。「分值N分」不算阶段切换，只是顺手从命中的
 * 那一行回抽一个数值（分值行在真实数据里既可能出现在选项之后，也可能出现在选项
 * **之前**，不能靠"切换到一个专属阶段"假设它的相对位置，见 SCORE_RE 命中处的说明）。 */
function splitBlockSections(lines: readonly string[]): {
  stemLines: string[];
  options: ParsedOption[];
  score: number | null;
  answerLines: string[];
  analysisLines: string[];
} {
  const stemLines: string[] = [];
  const options: ParsedOption[] = [];
  const answerLines: string[] = [];
  const analysisLines: string[] = [];
  let score: number | null = null;
  // 题面里没有分值时才用答案行里的（兜底）；解析区里的「分值N分」一律不取——吞题时被吞那道题的
  // 分值行落在上一题的解析区里（2021答案 数学第 19 题吞了第 20 题，「分值5分」覆盖了自己的「分值4分」）。
  let answerPhaseScore: number | null = null;

  type Phase = "stem" | "options" | "answer" | "analysis";
  let phase: Phase = "stem";
  let currentOptionKey: string | null = null;

  for (const labeledLine of lines) {
    for (const segment of splitLabeledSegments(labeledLine, phase !== "analysis")) {
      if (segment.kind === "analysis") {
        phase = "analysis";
        analysisLines.push(segment.text);
        continue;
      }
      if (segment.kind === "answer") {
        phase = "answer";
        answerLines.push(segment.text);
        continue;
      }
      const rawLine = segment.text;
    // 「分值N分」只是从命中的这一行里回抽出一个数值，不代表阶段切换、也不能把整行
    // 都当废料丢弃——实测有两种真实排布：(2021答案.pdf 第 1 页第 3 题) 分值单独
    // 占一行、紧跟在题干末尾的右括号后面，出现在全部选项**之前**；(2022答案.pdf
    // 第 18/21 页多处) 分值紧贴着题干正文粘在同一行末尾，如
    // 「与这首现代诗意义接近的一项是()分值3分」——这一行除了分值数字之外，前面那一大段
    // 才是真正的题干，早前的实现只要一命中 SCORE_RE 就把整行连带切换成一个专属阶段，
    // 后续无条件丢弃直到下一个答案/解析标签为止，第一种排布会把紧随其后的全部选项
    // 一并丢弃（选项数从 4 变成 0），第二种排布则会把这一行本身仅有的题干内容也丢掉
    // （stem 变成空字符串）——两者都是真实基准测试（08b 第二阶段）暴露的问题。
    // 修法：只挖掉匹配到的「分值N分」子串本身，这一行剩下的部分（可能在前、可能在后、
    // 也可能剩空）照常按当前阶段（stem/options）继续切分，不跳过整行。
      const scoreMatch = SCORE_RE.exec(rawLine);
      const line = scoreMatch ? rawLine.replace(SCORE_RE, "") : rawLine;
      if (scoreMatch?.[1]) {
        const value = Number.parseFloat(scoreMatch[1]);
        // 取题面（题干 / 选项）里**第一处**；同一题块后面再出现的只可能是被吞进来的题。
        if (phase === "stem" || phase === "options") score ??= value;
        else if (phase === "answer") answerPhaseScore ??= value;
      }

      if (phase === "answer") {
        answerLines.push(line);
        continue;
      }
      if (phase === "analysis") {
        analysisLines.push(line);
        continue;
      }

      // phase 是 stem 或 options——先按选项锚点切分这一行，可能产出多个段
      // （同一行挤了好几个选项是实测常态，见 splitLineIntoOptionSegments 的说明）。
      for (const option of splitLineIntoOptionSegments(line, currentOptionKey)) {
        if (option.optionKey) {
          phase = "options";
          currentOptionKey = option.optionKey;
          options.push({ key: option.optionKey, content: option.text });
          continue;
        }
        if (phase === "stem") {
          stemLines.push(option.text);
        } else {
          // phase === "options" 但这一段没有新的选项锚点——上一个选项的内容跨行/
          // 跨段延续，续接到当前选项而不是开一个新选项。
          const last = options.at(-1);
          if (last && currentOptionKey === last.key) last.content += option.text;
        }
      }
    }
  }

  return { stemLines, options, score: score ?? answerPhaseScore, answerLines, analysisLines };
}

/** 把一段文字按 `\n` 拆行，同时算出每一行在**这段文字自己**起点为 0 的相对偏移量——
 * 调用方（`parseQuestionsInSectionText`）再加上这段文字在整卷里的起始偏移量，
 * 换算成绝对偏移量。 */
function linesWithOffsets(text: string): { line: string; offset: number }[] {
  const lines = text.split("\n");
  const result: { line: string; offset: number }[] = [];
  let offset = 0;
  for (const line of lines) {
    result.push({ line, offset });
    offset += line.length + 1; // +1 补回被 split 吃掉的 "\n"
  }
  return result;
}

/** 根据一道题的绝对偏移量范围 `[startOffset, endOffset)` 算出它的页内跨度——找到
 * 覆盖起点和终点（`endOffset - 1`，即最后一个真正属于这道题的字符）的 `LineSpan`。
 * `lineSpans` 为空（调用方没有提供位置数据）时返回 `null`，不伪造跨度。 */
function computeQuestionSpan(
  lineSpans: readonly LineSpan[],
  startOffset: number,
  endOffset: number,
): QuestionSpan | null {
  if (lineSpans.length === 0) return null;
  const startSpan = findLineSpan(lineSpans, startOffset);
  const endSpan = findLineSpan(lineSpans, Math.max(startOffset, endOffset - 1));
  if (!startSpan || !endSpan) return null;
  return {
    pageNumberStart: startSpan.pageNumber,
    yStart: startSpan.y,
    pageNumberEnd: endSpan.pageNumber,
    yEnd: endSpan.y,
  };
}

/** 诊断里 `text` 的最大长度（按字符，不按 UTF-16 码元）。 */
const DIAGNOSTIC_TEXT_MAX_CHARS = 80;

/** 一段（同一道题 / 材料、同一页、同一段落类型）的文字行，框在全部解析完之后才算（要先做同页延伸）。 */
interface PartDraft {
  pageNumber: number;
  part: QuestionPart;
  lines: LineSpan[];
  /** 这一段第一行在整卷文本里的偏移量——全卷所有段按它排成阅读顺序。 */
  firstOffset: number;
}

/**
 * 一组原文行 → 逐行的位置与所属段——10d §1.1。题块里第一处带答案标签（`ANSWER_LABEL_RE`，以及行首的
 * 「答案：」，口径见 `splitLabeledSegments`）的那一行起算答案区（`answer`）；没有答案标签时退到第一处解析标签
 * （`ANALYSIS_LABEL_RE` 与行首的「解析：」；2024答案 英语部分只有【解析】）；两者都
 * 没有就只有题面（`question`）。`lineSpans` 为空时返回空数组，不伪造位置。`splitParts: false` 时整组都算
 * 题面（材料用）。`anchorIndex` 是题号锚点行的下标（前面是前导行）：它和它之前的行恒属题面——哪怕锚点行
 * 自己带着答案标签，也不能让一道题一个题面框都没有。框（`groupPartLines`）与 10e 的行布局（`lineLayoutOf`）
 * 都从这里取，两边的答案区起点是同一个。
 */
function partLinesOf(
  sourceLines: readonly SourceLine[],
  lineSpans: readonly LineSpan[],
  splitParts: boolean,
  anchorIndex = 0,
): { line: SourceLine; span: LineSpan; part: QuestionPart }[] {
  if (lineSpans.length === 0) return [];
  // 与 `splitBlockSections` 同一口径：进了解析区之后，行首的「答案：」不再算答案标签。
  let firstAnswer = -1;
  let firstAnalysis = -1;
  if (splitParts) {
    for (let index = anchorIndex + 1; index < sourceLines.length; index++) {
      const kinds = labelKindsOf(sourceLines[index]?.text ?? "", firstAnalysis < 0);
      if (kinds.answer && firstAnswer < 0) firstAnswer = index;
      if (kinds.analysis && firstAnalysis < 0) firstAnalysis = index;
    }
  }
  const answerStart = firstAnswer >= 0 ? firstAnswer : firstAnalysis;
  const result: { line: SourceLine; span: LineSpan; part: QuestionPart }[] = [];
  sourceLines.forEach((line, index) => {
    // 空串行没有文字可框（节尾那个 "\n" 被 split 出来的空尾巴、空页），不参与。
    if (line.text.trim().length === 0) return;
    const span = lineSpanAt(lineSpans, line.offset);
    if (!span) return;
    result.push({ line, span, part: answerStart >= 0 && index >= answerStart ? "answer" : "question" });
  });
  return result;
}

/** `partLinesOf` 的结果按 (页, 段) 分组，每组一个框，按阅读顺序排列。 */
function groupPartLines(
  sourceLines: readonly SourceLine[],
  lineSpans: readonly LineSpan[],
  splitParts: boolean,
  anchorIndex = 0,
): PartDraft[] {
  const groups = new Map<string, PartDraft>();
  for (const { line, span, part } of partLinesOf(sourceLines, lineSpans, splitParts, anchorIndex)) {
    const key = `${part}:${span.pageNumber}`;
    const group = groups.get(key);
    if (group) {
      // 同一物理行被切成两截（节从行中间开始）时会查到同一个 LineSpan，重复放进去不影响框。
      group.lines.push(span);
    } else {
      groups.set(key, { pageNumber: span.pageNumber, part, lines: [span], firstOffset: line.offset });
    }
  }
  // Map 保持插入顺序：题面各行都在答案区之前，所以结果天然是「题面各页 → 答案区各页」。
  return [...groups.values()];
}

function bandOf(span: LineSpan): LineBand {
  return { pageNumber: span.pageNumber, top: span.yTop ?? span.y, bottom: span.yBottom ?? span.y };
}

/** 10e：题块 → 原始文字行布局（与框同一套行、同一个答案区起点，见 `partLinesOf`）。同一物理行被切成两截时
 * 只记一次。 */
function lineLayoutOf(block: QuestionBlock, lineSpans: readonly LineSpan[]): QuestionLineLayout {
  const anchorSpan = lineSpans.length > 0 ? lineSpanAt(lineSpans, block.startOffset) : null;
  const lines: QuestionLineLayout["lines"] = [];
  let previous: LineSpan | null = null;
  for (const { span, part } of partLinesOf(
    [...block.leadLines, ...block.sourceLines],
    lineSpans,
    true,
    block.leadLines.length,
  )) {
    if (span === previous) continue;
    previous = span;
    lines.push({ band: bandOf(span), part });
  }
  return { anchor: anchorSpan ? bandOf(anchorSpan) : null, lines };
}

function truncateDiagnosticText(text: string): string {
  return Array.from(text.trim()).slice(0, DIAGNOSTIC_TEXT_MAX_CHARS).join("");
}

/**
 * 一节里的解析诊断——10d §1.1，按行序单遍扫描：
 *
 * - 题号锚点行开启一个新题块，同时清零「已进入答案/解析区」与「答案标签计数」；
 * - 行首命中 `LOOSE_QUESTION_ANCHOR_RE` 却不是锚点、且当前不在答案/解析区里 → `unrecognized_anchor`。
 *   第一个锚点之前的行也要查（节里第一题的题号被拒时，它整道题都在第一个锚点之前，最需要报出来）；
 *   答案/解析区从本题块第一处答案标签或解析标签开始，到下一个锚点为止——解析里的「1.」「2.」分点不算；
 *   已经认定为材料的行（`materialOffsets`）也不算——材料正文里的「3.5 million…」不是题号；
 * - 同一题块里第 2 次出现答案标签（`ANSWER_LABEL_RE` 或行首「答案：」）→ `swallowed_question`，位置取第 2 个答案标签那一行
 *   （每个题块只报一次）。
 */
function collectSectionDiagnostics(
  lines: readonly SourceLine[],
  sectionLabel: string,
  pageBreaks: readonly PageBreak[],
  lineSpans: readonly LineSpan[],
  materialOffsets: ReadonlySet<number>,
): ParseDiagnostic[] {
  const diagnostics: ParseDiagnostic[] = [];
  const locate = (offset: number): { pageNumber: number; y: number } => {
    const span = lineSpanAt(lineSpans, offset);
    if (span) return { pageNumber: span.pageNumber, y: round3(span.yTop ?? span.y) };
    return { pageNumber: pageNumberForOffset(pageBreaks, offset), y: 0 };
  };

  let blockNumber: string | null = null;
  let inAnswerRegion = false;
  let answerLabelCount = 0;
  for (const { text: line, offset } of lines) {
    const anchor = QUESTION_ANCHOR_RE.exec(line);
    if (anchor?.[1]) {
      blockNumber = anchor[1];
      inAnswerRegion = false;
      answerLabelCount = 0;
    } else if (!inAnswerRegion && !materialOffsets.has(offset)) {
      const loose = LOOSE_QUESTION_ANCHOR_RE.exec(line);
      if (loose?.[1]) {
        diagnostics.push({
          kind: "unrecognized_anchor",
          sectionLabel,
          number: loose[1],
          ...locate(offset),
          text: truncateDiagnosticText(line),
        });
      }
    }

    const kinds = labelKindsOf(line);
    if (kinds.answer) {
      inAnswerRegion = true;
      answerLabelCount += 1;
      if (answerLabelCount === 2 && blockNumber !== null) {
        diagnostics.push({
          kind: "swallowed_question",
          sectionLabel,
          number: blockNumber,
          ...locate(offset),
          text: truncateDiagnosticText(line),
        });
      }
    } else if (kinds.analysis) {
      inAnswerRegion = true;
    }
  }
  return diagnostics;
}

// ── 材料 ─────────────────────────────────────────────────────

/** 一节的扫描结果：全部行、第一个锚点之前的行、题块。 */
interface SectionScan {
  section: ParsedSection;
  /** 在 `sections` 里的下标——判断两个题目节是否紧挨着。 */
  sectionIndex: number;
  lines: SourceLine[];
  preamble: SourceLine[];
  blocks: QuestionBlock[];
}

interface MaterialDraft {
  origin: MaterialOrigin;
  /** 材料归哪一节（`scans` 下标）、它之后的第一道题是该节的第几块。 */
  scanIndex: number;
  firstBlock: number;
  /** 材料的全部行（算框、算位置）；`contentLines` 是算正文的那部分（`instruction` 不含说明段）。 */
  lines: SourceLine[];
  contentLines: SourceLine[];
  stated: string[] | null;
  startOffset: number;
  endOffset: number;
  /** 从哪个题块的尾巴切下来的——成员为空、要撤销切割时据此恢复；节首材料为 `null`。 */
  cutFrom: { block: QuestionBlock; sourceLines: SourceLine[]; endOffset: number } | null;
}

interface MaterialCut {
  /** `stemPrefix`：版式边界可靠、但短到不成材料（`isSubstantialMaterial` 不满足）——这段属于下一题的
   * 题干开头，不再留在上一题的解析里。 */
  kind: "material" | "stemPrefix";
  /** 材料首行在 `lines` 里的下标。 */
  start: number;
  /** 正文从哪一行开始（`instruction` 跳过说明段）。 */
  contentFrom: number;
  origin: MaterialOrigin;
  stated: string[] | null;
}

/**
 * 在一串行（题块尾巴或节首）里找材料的起点。`floor` 是允许材料开始的最小下标（题块里是 1，锚点行本身
 * 不能算；节首是 0）。先找显式说明（`instruction`，不论在不在答案区）；没有说明且 `layoutRegion` 给出了
 * 答案/解析区起点时，再按版式找 `between` 边界（见 `materials.ts::findLayoutMaterialStart`）。
 */
function findMaterialCut(
  lines: readonly SourceLine[],
  lineSpans: readonly LineSpan[],
  floor: number,
  layoutRegion: number | null,
): MaterialCut | null {
  const spans = lines.map((line) => (lineSpans.length > 0 ? lineSpanAt(lineSpans, line.offset) : null));
  const isLabel = (index: number) => isLabelLine(lines[index]?.text ?? "");
  for (let k = floor; k < lines.length; k++) {
    const text = lines[k]?.text ?? "";
    if (QUESTION_ANCHOR_RE.test(text)) continue;
    const stated = parseInstructionMembers(text);
    if (stated) {
      return {
        kind: "material",
        start: paragraphStartOf(spans, isLabel, k, floor),
        contentFrom: k + 1,
        origin: "instruction",
        stated,
      };
    }
  }
  if (layoutRegion === null || layoutRegion < 0 || lineSpans.length === 0) return null;
  const start = findLayoutMaterialStart(spans, isLabel, layoutRegion);
  if (start < 0) return null;
  const tail = lines.slice(start);
  // 尾巴里还有答案/解析标签，说明这其实是一道锚点失效、被吞进来的题（swallowed_question），不是材料。
  if (tail.some((line) => isLabelLine(line.text))) return null;
  const kind = isSubstantialMaterial(tail.map((line) => line.text)) ? "material" : "stemPrefix";
  return { kind, start, contentFrom: start, origin: "between", stated: null };
}

/** 题块的题干、题面文字（题干 + 选项，不含答案/解析）——成员推断用。 */
function blockStemText(block: QuestionBlock): { stem: string; text: string } {
  const { stemLines, options } = splitBlockSections(blockTextLines(block));
  const stem = stemLines.join("");
  return { stem, text: stem + options.map((option) => option.content).join("") };
}

function joinContent(lines: readonly SourceLine[]): string {
  return lines
    .map((line) => line.text)
    .join("")
    .trim();
}

/**
 * 全卷材料识别（10d §三），会**原地切短**被切的题块（`sourceLines`/`endOffset`），让材料不再进上一题的
 * 解析 / 答案 / 选项：
 *
 * - **节首**（`preamble`，去掉第 0 行——节标题或卷首标题）：有显式说明 → `instruction`；否则够长
 *   （`isSubstantialMaterial`）→ `leading`。
 * - **题块尾巴**：`findMaterialCut`。切下来的材料之后如果还有本节的题，它属于本节；如果这是本节最后一块、
 *   而下一个题目节紧挨着且直接从题号开始（结构推断出的节，如 2023答案 第 2 节——节的起点就是第一个
 *   题号，「王子猷居山阴…」落在上一节最后一题的尾巴里），它就是下一节的 `leading` 材料；两者都不是
 *   （全卷最后、或下一节有标题行）就不切，保持旧行为。版式边界可靠、但短到不成材料的尾巴
 *   （`stemPrefix`）挪成下一题的前导行（`QuestionBlock.leadLines`），规则同上：没有下一题就不动。
 * - **成员**：`instruction` 用说明给出的范围；另两种取材料之后连续的题，直到本节下一则材料或节末，
 *   再按与材料有没有关系截短（`materials.ts::inferMaterialMembers`）。从题块尾巴切下来的材料（版式
 *   边界可靠）推不出成员时至少归紧跟着的那道题；节首材料推不出成员就不输出。切掉又没输出的尾巴还给
 *   原题块。
 */
function detectMaterials(scans: readonly SectionScan[], lineSpans: readonly LineSpan[]): MaterialDraft[] {
  const drafts: MaterialDraft[] = [];
  scans.forEach((scan, scanIndex) => {
    const body = scan.preamble.slice(1);
    const cut = findMaterialCut(body, lineSpans, 0, null);
    if (cut) {
      const lines = body.slice(cut.start).filter((line) => line.text.trim().length > 0);
      if (lines.length > 0) {
        drafts.push({
          origin: "instruction",
          scanIndex,
          firstBlock: 0,
          lines,
          contentLines: body.slice(cut.contentFrom),
          stated: cut.stated,
          startOffset: lines[0]?.offset ?? 0,
          endOffset: scan.blocks[0]?.startOffset ?? scan.lines.at(-1)?.offset ?? 0,
          cutFrom: null,
        });
      }
    } else {
      const lines = body.filter((line) => line.text.trim().length > 0);
      if (isSubstantialMaterial(lines.map((line) => line.text))) {
        drafts.push({
          origin: "leading",
          scanIndex,
          firstBlock: 0,
          lines,
          contentLines: lines,
          stated: null,
          startOffset: lines[0]?.offset ?? 0,
          endOffset: scan.blocks[0]?.startOffset ?? 0,
          cutFrom: null,
        });
      }
    }

    scan.blocks.forEach((block, blockIndex) => {
      const regionStart = block.sourceLines.findIndex((line, index) => index > 0 && isLabelLine(line.text));
      const blockCut = findMaterialCut(block.sourceLines, lineSpans, 1, regionStart);
      if (!blockCut) return;

      let targetScan = scanIndex;
      let firstBlock = blockIndex + 1;
      let origin = blockCut.origin;
      if (firstBlock >= scan.blocks.length) {
        const next = scans[scanIndex + 1];
        const adjacent = next !== undefined && next.sectionIndex === scan.sectionIndex + 1;
        const startsWithQuestion = adjacent && next.preamble.every((line) => line.text.trim().length === 0);
        if (!next || !startsWithQuestion || next.blocks.length === 0) return;
        targetScan = scanIndex + 1;
        firstBlock = 0;
        if (origin === "between") origin = "leading";
      }

      if (blockCut.kind === "stemPrefix") {
        const nextBlock = scans[targetScan]?.blocks[firstBlock];
        if (!nextBlock) return;
        const tail = block.sourceLines.slice(blockCut.start);
        nextBlock.leadLines = [...tail, ...nextBlock.leadLines];
        block.endOffset = tail[0]?.offset ?? block.endOffset;
        block.sourceLines = block.sourceLines.slice(0, blockCut.start);
        return;
      }

      const original = { block, sourceLines: block.sourceLines, endOffset: block.endOffset };
      const lines = block.sourceLines.slice(blockCut.start);
      const startOffset = lines[0]?.offset ?? block.endOffset;
      drafts.push({
        origin,
        scanIndex: targetScan,
        firstBlock,
        lines: lines.filter((line) => line.text.trim().length > 0),
        contentLines: block.sourceLines.slice(blockCut.contentFrom),
        stated: blockCut.stated,
        startOffset,
        endOffset: block.endOffset,
        cutFrom: original,
      });
      block.sourceLines = block.sourceLines.slice(0, blockCut.start);
      block.endOffset = startOffset;
    });
  });

  // 成员：按节、从后往前算——前一则材料的成员要停在「下一则**保留下来的**材料」之前。
  const kept: MaterialDraft[] = [];
  const members = new Map<MaterialDraft, string[]>();
  const sorted = [...drafts].sort((a, b) => a.scanIndex - b.scanIndex || a.startOffset - b.startOffset);
  for (let i = sorted.length - 1; i >= 0; i--) {
    const draft = sorted[i];
    if (!draft) continue;
    const scan = scans[draft.scanIndex];
    if (!scan) continue;
    let numbers: string[];
    if (draft.stated) {
      numbers = draft.stated;
    } else {
      const nextKept = kept.find((other) => other.scanIndex === draft.scanIndex);
      const stop = nextKept ? nextKept.firstBlock : scan.blocks.length;
      const candidates = scan.blocks
        .slice(draft.firstBlock, stop)
        .map((block) => ({ number: block.number, ...blockStemText(block) }));
      numbers = inferMaterialMembers(joinContent(draft.contentLines), candidates);
      // 从题块尾巴上按版式切下来的材料，边界本身就是可靠信号：看不出关系时至少归给紧跟着的那道题，
      // 不因为成员推断保守就把整段材料塞回上一题的解析（节首材料没有这个保底，见模块说明）。
      const firstCandidate = candidates[0];
      if (numbers.length === 0 && draft.cutFrom && firstCandidate) numbers = [firstCandidate.number];
    }
    if (numbers.length === 0) {
      if (draft.cutFrom) {
        draft.cutFrom.block.sourceLines = draft.cutFrom.sourceLines;
        draft.cutFrom.block.endOffset = draft.cutFrom.endOffset;
      }
      continue;
    }
    members.set(draft, numbers);
    kept.unshift(draft);
  }
  for (const draft of kept) draft.stated = members.get(draft) ?? [];
  return kept;
}

/** 题块 → 题目（不含框，框在全卷延伸之后才定）。 */
function buildQuestion(
  block: QuestionBlock,
  sectionLabel: string,
  pageBreaks: readonly PageBreak[],
  lineSpans: readonly LineSpan[],
): ParsedQuestion {
  const { stemLines, options, score, answerLines, analysisLines } = splitBlockSections(blockTextLines(block));
  const stem = stemLines.join("").trim();
  const analysis = analysisLines.join("").trim();
  const answerText = answerLines.join("").trim();

  let answer = answerText;
  let answerSource: AnswerSource | null = answerText.length > 0 ? "original" : null;
  if (answer.length === 0) {
    // 先按 08b §3.4 的句式回抽；都不中再看解析开头的选项字母（优先级最低）。例外：句式回抽到的字母是
    // 开头字母的真子集时取开头——「答案解析：AD。…应该选 A 土豆和 D 胡萝卜」按句式只抽得到 A
    // （2024答案 模拟题目第 2 题、正式题目第 19 题实测）。
    const inferred = inferAnswerFromAnalysis(analysis);
    const leading = leadingAnswerLetters(analysis, options);
    const chosen = inferred !== null && leading !== null && isStrictLetterSubset(inferred, leading) ? leading : (inferred ?? leading);
    if (chosen !== null) {
      answer = chosen;
      answerSource = "inferred";
    }
  }

  return {
    sectionLabel,
    number: block.number,
    type: inferQuestionType(options, answer),
    stem,
    options,
    answer,
    analysis,
    score,
    pageNumber: pageNumberForOffset(pageBreaks, block.startOffset),
    answerSource,
    span: computeQuestionSpan(lineSpans, block.leadLines[0]?.offset ?? block.startOffset, block.endOffset),
    spans: [],
  };
}

/**
 * 顶层入口：给定整卷阅读顺序文本与 `parseSections` 识别出的节列表，按节切分范围后
 * 逐节切题，返回全卷题目（保持节的出现顺序，节内保持题号出现顺序）。非题目节
 * （`isQuestionSection: false`，如「考情汇总」）整节跳过，不产出任何题目。
 *
 * `pageBreaks` 省略时视为整份文档只有一页——调用方如果是多页拼接的文本（教师端上传
 * 流程的真实用法），必须显式传入每页在拼接文本里的起始偏移量，否则每道题的
 * `pageNumber` 都会被当成第 1 页。
 *
 * `lineSpans` 省略时每道题的 `span` 恒为 `null`——08b 第二阶段新增的可选能力，用于
 * `associateImages.ts` 按坐标把图片归属到题目，不提供不影响题目本身的其余字段。
 */
export function parseQuestions(
  fullText: string,
  sections: readonly ParsedSection[],
  pageBreaks: readonly PageBreak[] = SINGLE_PAGE_BREAKS,
  lineSpans: readonly LineSpan[] = [],
): ParsedQuestion[] {
  return parseQuestionsDetailed(fullText, sections, pageBreaks, lineSpans).questions;
}

/**
 * `parseQuestions()` 的完整版：同样的题目，外加 10d §三的材料与 §1.1 的解析诊断（都按阅读顺序），以及 10e
 * 图片分区用的逐题原始文字行布局（`layouts`，与 `questions` 一一对应）。
 * 诊断只在题目节里扫——非题目节（考情汇总之类）里的「1.」本来就不是题号。框只按文字行算、并做了同页
 * 延伸（`regionBoxes.ts` 第 2 步）；并图（第 3 步）需要图片，由 `textLayerDocument.ts` 在归属之后做。
 * 上送 `textParseResult` 的调用方（`buildTextParseResult.ts`、`run-path-a.ts`）走 `textLayerDocument.ts`。
 */
export function parseQuestionsDetailed(
  fullText: string,
  sections: readonly ParsedSection[],
  pageBreaks: readonly PageBreak[] = SINGLE_PAGE_BREAKS,
  lineSpans: readonly LineSpan[] = [],
): ParseQuestionsResult {
  const scans: SectionScan[] = [];
  sections.forEach((section, sectionIndex) => {
    if (!section.isQuestionSection) return;
    const nextSection = sections[sectionIndex + 1];
    const end = nextSection ? nextSection.startOffset : fullText.length;
    const lines = linesWithOffsets(fullText.slice(section.startOffset, end)).map(({ line, offset }) => ({
      text: line,
      offset: section.startOffset + offset,
    }));
    const { preamble, blocks } = splitIntoBlocks(lines, end);
    scans.push({ section, sectionIndex, lines, preamble, blocks });
  });

  const drafts = detectMaterials(scans, lineSpans);

  const questions: ParsedQuestion[] = [];
  const questionParts: PartDraft[][] = [];
  const layouts: QuestionLineLayout[] = [];
  const firstQuestionIndex: number[] = [];
  for (const scan of scans) {
    firstQuestionIndex.push(questions.length);
    for (const block of scan.blocks) {
      questions.push(buildQuestion(block, scan.section.label, pageBreaks, lineSpans));
      questionParts.push(
        groupPartLines([...block.leadLines, ...block.sourceLines], lineSpans, true, block.leadLines.length),
      );
      layouts.push(lineLayoutOf(block, lineSpans));
    }
  }

  const materialCounters = new Map<number, number>();
  const materialParts: PartDraft[][] = [];
  const materials: ParsedMaterial[] = drafts.map((draft) => {
    const scan = scans[draft.scanIndex];
    const section = scan?.section;
    const n = (materialCounters.get(draft.scanIndex) ?? 0) + 1;
    materialCounters.set(draft.scanIndex, n);
    const firstLine = draft.lines[0];
    const firstSpan = firstLine ? lineSpanAt(lineSpans, firstLine.offset) : null;
    materialParts.push(groupPartLines(draft.lines, lineSpans, false));
    return {
      materialKey: `s${section?.ordinal ?? draft.scanIndex + 1}-m${n}`,
      sectionLabel: section?.label ?? "",
      content: joinContent(draft.contentLines),
      pageNumber: firstSpan?.pageNumber ?? pageNumberForOffset(pageBreaks, draft.startOffset),
      spans: [],
      memberNumbers: draft.stated ?? [],
      origin: draft.origin,
      span: computeQuestionSpan(lineSpans, draft.startOffset, draft.endOffset),
      insertBefore: (firstQuestionIndex[draft.scanIndex] ?? questions.length) + draft.firstBlock,
    };
  });

  // 全卷所有段按阅读顺序排好，做同页延伸（题面段、材料段向下延到下一个块之前）。
  const blockParts: (BlockPart & { firstOffset: number; draft: PartDraft })[] = [];
  const collect = (drafts: readonly PartDraft[], extendable: (part: QuestionPart) => boolean) => {
    for (const draft of drafts) {
      const bbox = boxForLines(draft.lines);
      const textTop = Math.min(...draft.lines.map((line) => line.yTop ?? line.y));
      blockParts.push({
        pageNumber: draft.pageNumber,
        bbox,
        textTop,
        extend: extendable(draft.part),
        firstOffset: draft.firstOffset,
        draft,
      });
    }
  };
  questionParts.forEach((parts) => collect(parts, (part) => part === "question"));
  materialParts.forEach((parts) => collect(parts, () => true));
  blockParts.sort((a, b) => a.firstOffset - b.firstOffset);
  extendToNextBlocks(blockParts);
  const boxOf = new Map(blockParts.map((part) => [part.draft, part.bbox]));
  const toSpans = (drafts: readonly PartDraft[]): QuestionPartSpan[] =>
    drafts.map((draft) => ({
      pageNumber: draft.pageNumber,
      part: draft.part,
      bbox: boxOf.get(draft) ?? boxForLines(draft.lines),
    }));
  questions.forEach((question, index) => {
    question.spans = toSpans(questionParts[index] ?? []);
  });
  materials.forEach((material, index) => {
    material.spans = toSpans(materialParts[index] ?? []);
  });

  const materialOffsets = new Set(drafts.flatMap((draft) => draft.lines.map((line) => line.offset)));
  const diagnostics = scans.flatMap((scan) =>
    collectSectionDiagnostics(scan.lines, scan.section.label, pageBreaks, lineSpans, materialOffsets),
  );

  return { questions, materials, diagnostics, layouts };
}
