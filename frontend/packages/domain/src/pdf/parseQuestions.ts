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

export type AnswerSource = "original" | "inferred";

/** 与后端 `jianti_domains.enums.QuestionType` 取值逐字对齐——旧系统 `lib/types.ts:13`
 * 的四个题型。 */
export type QuestionType = "single" | "multiple" | "fill" | "answer";

export interface ParsedOption {
  key: string;
  content: string;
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

/** 题号锚点：行首 1~2 位数字 + 「.」或「、」，且紧跟字母/汉字/括号——排除「1.5 千克」
 * 这类小数、「1:2」这类比例被误认成题号（08b 文档 §3.3）。 */
const QUESTION_ANCHOR_RE = /^(\d{1,2})[.、](?=[A-Za-z一-鿿（(])/;

/** 选项锚点：字母 A-H + 分隔符（半角/顿号/全角句号），前面是行首或空白——不要求独占
 * 一行，实测多个选项经常挤在同一行（如「A. Chongcao  B. Danggui  C. Gouqi  D.
 * Jinyinhua」），必须在行内也能切分，不能只认行首第一个。 */
const OPTION_INLINE_RE = /(?<=^|\s)([A-H])[.、．]\s*/g;

interface LineSegment {
  optionKey: string | null;
  text: string;
}

/** 把一行按选项锚点切成若干段：锚点之前的剩余文字（可能为空）是一段，之后每个锚点
 * 各开一段，段的内容延伸到下一个锚点（或行尾）为止。没有任何锚点时整行是唯一一段。 */
function splitLineIntoOptionSegments(line: string): LineSegment[] {
  const matches: { key: string; start: number; contentStart: number }[] = [];
  const re = new RegExp(OPTION_INLINE_RE);
  let match: RegExpExecArray | null;
  while ((match = re.exec(line)) !== null) {
    const key = match[1];
    if (key) matches.push({ key, start: match.index, contentStart: re.lastIndex });
  }
  if (matches.length === 0) return [{ optionKey: null, text: line }];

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
}

/** 按题号锚点把一节的正文切成若干块——每块从一个题号锚点开始，到下一个锚点（或节末）
 * 为止。`lineOffsets[i]` 是 `lines[i]` 在整卷拼接文本里的绝对起始偏移量，两个数组
 * 一一对应（调用方负责保证长度相同）。 */
function splitIntoBlocks(lines: readonly string[], lineOffsets: readonly number[]): QuestionBlock[] {
  const blocks: QuestionBlock[] = [];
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

/** 把一道题的行数组切成题干 / 选项 / 分值 / 答案区 / 解析区五段——选项锚点、「分值N分」、
 * 「正确答案:」各自是一次阶段切换，前一阶段到此为止，见模块顶部说明。 */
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

  type Phase = "stem" | "options" | "score" | "answer" | "analysis";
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
    const scoreMatch = SCORE_RE.exec(rawLine);
    if (scoreMatch?.[1]) {
      // 「分值N分」自成一个阶段切换点——既不属于上一个选项的延续内容，也不需要
      // 再进入 answer/analysis 才能结束；后续未打标签的行（理论上不该出现）直接丢弃。
      phase = "score";
      score = Number.parseInt(scoreMatch[1], 10);
      continue;
    }

    if (phase === "answer") {
      answerLines.push(rawLine);
      continue;
    }
    if (phase === "analysis") {
      analysisLines.push(rawLine);
      continue;
    }
    if (phase === "score") {
      // 分值行到「正确答案:」/「答案解析:」之间理论上不该再有内容——真出现时既不是
      // 选项延续也不是题干，直接丢弃好过悄悄接到上一个选项后面。
      continue;
    }

    // phase 是 stem 或 options——先按选项锚点切分这一行，可能产出多个段
    // （同一行挤了好几个选项是实测常态，见 splitLineIntoOptionSegments 的说明）。
    for (const segment of splitLineIntoOptionSegments(rawLine)) {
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

/**
 * 在给定的一节文字（已经按 `parseSections` 切好范围）里识别全部题目。
 *
 * `sectionText` 只包含这一节自己的文字——调用方（`parseQuestions`）负责按节切好范围
 * 再调用本函数，这里不做跨节判断。`sectionStartOffset` 是这段文字在整卷拼接文本里的
 * 起始偏移量，`pageBreaks` 用来把每道题的绝对偏移量换算成页码。
 */
function parseQuestionsInSectionText(
  sectionText: string,
  sectionLabel: string,
  sectionStartOffset: number,
  pageBreaks: readonly PageBreak[],
): ParsedQuestion[] {
  const positioned = linesWithOffsets(sectionText);
  const lines = positioned.map((p) => p.line);
  const lineOffsets = positioned.map((p) => sectionStartOffset + p.offset);

  return splitIntoBlocks(lines, lineOffsets).map((block) => {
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
 */
export function parseQuestions(
  fullText: string,
  sections: readonly ParsedSection[],
  pageBreaks: readonly PageBreak[] = SINGLE_PAGE_BREAKS,
): ParsedQuestion[] {
  const questions: ParsedQuestion[] = [];
  for (let i = 0; i < sections.length; i++) {
    const section = sections[i];
    if (!section || !section.isQuestionSection) continue;
    const nextSection = sections[i + 1];
    const end = nextSection ? nextSection.startOffset : fullText.length;
    const sectionText = fullText.slice(section.startOffset, end);
    questions.push(
      ...parseQuestionsInSectionText(sectionText, section.label, section.startOffset, pageBreaks),
    );
  }
  return questions;
}
