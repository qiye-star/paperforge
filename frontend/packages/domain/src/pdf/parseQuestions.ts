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
 */

import type { ParsedSection } from "./parseSections";
import { QUESTION_ANCHOR_RE } from "./questionAnchors.ts";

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
 * 字母紧挨着、中间什么都没有的情况。 */
function splitLineIntoOptionSegments(line: string): LineSegment[] {
  const matches: { key: string; start: number; contentStart: number }[] = [];
  const re = new RegExp(OPTION_INLINE_RE);
  let match: RegExpExecArray | null;
  while ((match = re.exec(line)) !== null) {
    const key = match[1];
    if (key) matches.push({ key, start: match.index, contentStart: re.lastIndex });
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

const SCORE_RE = /分值\s*(\d+)\s*分/;
/** 答案标签有两种实测写法：「正确答案:」（2020-2023 卷）与「【答案】」（2024 卷）。 */
const ANSWER_LABEL_RE = /正确答案[:：]|【答案】/;
/** 解析标签同样两种写法：「答案解析:」与「【解析】」（同上，2024 卷）。 */
const ANALYSIS_LABEL_RE = /答案解析[:：]|【解析】/;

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

interface QuestionBlock {
  number: string;
  lines: string[];
  /** 题号锚点所在行、在整卷拼接文本里的绝对字符偏移量——用来反查页码。 */
  startOffset: number;
  /** 这道题结束的位置（下一道题的 `startOffset`，或本节末尾）——08b 第二阶段用它
   * 反查这道题最后一行落在哪个 `LineSpan`，计算 `QuestionSpan.pageNumberEnd`/`yEnd`。
   * 由 `withEndOffsets` 补上，`splitIntoBlocks` 自己不知道"下一块从哪开始"。 */
  endOffset: number;
}

/** `splitIntoBlocks` 逐行扫描时还不知道"下一块从哪开始"，只能在拿到完整块数组之后
 * 才能补上每一块的 `endOffset`——最后一块的结束位置是调用方传入的本节末尾偏移量。 */
function withEndOffsets(
  blocks: readonly Omit<QuestionBlock, "endOffset">[],
  sectionEndOffset: number,
): QuestionBlock[] {
  return blocks.map((block, index) => ({
    ...block,
    endOffset: blocks[index + 1]?.startOffset ?? sectionEndOffset,
  }));
}

/** 按题号锚点把一节的正文切成若干块——每块从一个题号锚点开始，到下一个锚点（或节末）
 * 为止。`lineOffsets[i]` 是 `lines[i]` 在整卷拼接文本里的绝对起始偏移量，两个数组
 * 一一对应（调用方负责保证长度相同）。 */
function splitIntoBlocks(
  lines: readonly string[],
  lineOffsets: readonly number[],
): Omit<QuestionBlock, "endOffset">[] {
  const blocks: Omit<QuestionBlock, "endOffset">[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? "";
    const anchor = QUESTION_ANCHOR_RE.exec(line);
    if (anchor?.[1]) {
      // 题号锚点本身所在行，去掉锚点部分之后剩下的内容归入这道题的第一行正文。
      const rest = line.slice(anchor[0].length);
      blocks.push({ number: anchor[1], lines: rest.length > 0 ? [rest] : [], startOffset: lineOffsets[i] ?? 0 });
      continue;
    }
    const current = blocks.at(-1);
    if (current) current.lines.push(line);
    // 第一个题号锚点出现之前的内容（节标题本身之类）不属于任何题，直接丢弃。
  }
  return blocks;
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

  type Phase = "stem" | "options" | "answer" | "analysis";
  let phase: Phase = "stem";
  let currentOptionKey: string | null = null;

  for (const rawLine of lines) {
    if (ANALYSIS_LABEL_RE.test(rawLine)) {
      phase = "analysis";
      analysisLines.push(rawLine.replace(ANALYSIS_LABEL_RE, ""));
      continue;
    }
    if (ANSWER_LABEL_RE.test(rawLine)) {
      phase = "answer";
      answerLines.push(rawLine.replace(ANSWER_LABEL_RE, ""));
      continue;
    }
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
      score = Number.parseInt(scoreMatch[1], 10);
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
    for (const segment of splitLineIntoOptionSegments(line)) {
      if (segment.optionKey) {
        phase = "options";
        currentOptionKey = segment.optionKey;
        options.push({ key: segment.optionKey, content: segment.text });
        continue;
      }
      if (phase === "stem") {
        stemLines.push(segment.text);
      } else {
        // phase === "options" 但这一段没有新的选项锚点——上一个选项的内容跨行/
        // 跨段延续，续接到当前选项而不是开一个新选项。
        const last = options.at(-1);
        if (last && currentOptionKey === last.key) last.content += segment.text;
      }
    }
  }

  return { stemLines, options, score, answerLines, analysisLines };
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

/**
 * 在给定的一节文字（已经按 `parseSections` 切好范围）里识别全部题目。
 *
 * `sectionText` 只包含这一节自己的文字——调用方（`parseQuestions`）负责按节切好范围
 * 再调用本函数，这里不做跨节判断。`sectionStartOffset` 是这段文字在整卷拼接文本里的
 * 起始偏移量，`pageBreaks` 用来把每道题的绝对偏移量换算成页码。`lineSpans` 为空数组
 * 时每道题的 `span` 恒为 `null`（08b 第二阶段新增的可选能力，不提供不影响其余字段）。
 */
function parseQuestionsInSectionText(
  sectionText: string,
  sectionLabel: string,
  sectionStartOffset: number,
  sectionEndOffset: number,
  pageBreaks: readonly PageBreak[],
  lineSpans: readonly LineSpan[],
): ParsedQuestion[] {
  const positioned = linesWithOffsets(sectionText);
  const lines = positioned.map((p) => p.line);
  const lineOffsets = positioned.map((p) => sectionStartOffset + p.offset);

  return withEndOffsets(splitIntoBlocks(lines, lineOffsets), sectionEndOffset).map((block) => {
    const { stemLines, options, score, answerLines, analysisLines } = splitBlockSections(block.lines);
    const stem = stemLines.join("").trim();
    const analysis = analysisLines.join("").trim();
    const answerText = answerLines.join("").trim();

    let answer = answerText;
    let answerSource: AnswerSource | null = answerText.length > 0 ? "original" : null;
    if (answer.length === 0) {
      const inferred = inferAnswerFromAnalysis(analysis);
      if (inferred !== null) {
        answer = inferred;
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
      span: computeQuestionSpan(lineSpans, block.startOffset, block.endOffset),
    };
  });
}

/**
 * 顶层入口：给定整卷阅读顺序文本与 `parseSections` 识别出的节列表，按节切分范围后
 * 逐节调用 `parseQuestionsInSectionText`，返回全卷题目（保持节的出现顺序，节内保持
 * 题号出现顺序）。非题目节（`isQuestionSection: false`，如「考情汇总」）整节跳过，
 * 不产出任何题目。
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
  const questions: ParsedQuestion[] = [];
  for (let i = 0; i < sections.length; i++) {
    const section = sections[i];
    if (!section || !section.isQuestionSection) continue;
    const nextSection = sections[i + 1];
    const end = nextSection ? nextSection.startOffset : fullText.length;
    const sectionText = fullText.slice(section.startOffset, end);
    questions.push(
      ...parseQuestionsInSectionText(sectionText, section.label, section.startOffset, end, pageBreaks, lineSpans),
    );
  }
  return questions;
}
