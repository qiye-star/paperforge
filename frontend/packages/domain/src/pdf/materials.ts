/**
 * 材料题（阅读材料 + 若干小题）的路径 A 识别规则——docs/rebuild/10d §三。`parseQuestions.ts` 负责按块
 * 切题，这里只放三件与「这段正文是不是材料」有关的纯判断，供它调用：
 *
 * 1. **显式说明**（`instruction`）：英语卷「Read the following passage and choose the best answer to
 *    Question 25-27.」「…answer Question 16-20.」这类行——成员题号由说明本身给出（`parseInstructionMembers`）。
 * 2. **版式边界**（`between` / `leading`）：答案卷里「答案解析」之后、下一个题号之前的长段正文。文字层里
 *    唯一可靠的信号是版式：5 份真卷的答案 / 解析行一律比题面小一号（行高约 1.32% vs 1.61%，2020/2021
 *    卷 1.03% vs 1.25%），解析区内行距约 0.5~1.2%，而下一块内容前的空白约 3~4%，材料首行还有首行缩进。
 *    `findLayoutMaterialStart` 要求「段落分隔（大空白或首行缩进）」**且**「这段字号/左边界与解析区不同」
 *    同时成立，才认定解析在这里结束；没有可靠信号就返回 -1，调用方保持旧行为（整段仍归上一题解析），
 *    不猜。
 * 3. **成员推断**（`inferMaterialMembers`）：没有显式说明的材料，成员取「材料之后连续的题，直到下一则
 *    材料或节末」，再按「与材料有没有关系」截短——见该函数说明。这只是假设，最终由视觉路径的核实协议
 *    `confirm`/`correct`。
 */

import type { LineSpan } from "./parseQuestions.ts";

export type MaterialOrigin = "leading" | "instruction" | "between";

/** 显式说明行：同一行里出现 answer/read，后面跟「Question(s) N」或「Question(s) N-M」。
 * 实测写法（2022/2023答案）：「…and choose the best answer to Question 11-15.」「Read the following
 * poster and answer Question 16-20.」「…answer to Question 22.」。连字符兼容半角、en/em dash、波浪号。
 * 「15. What does the question number stand for」这类题干里的 question 后面不跟数字，不会命中。 */
export const MATERIAL_INSTRUCTION_RE =
  /\b(?:answer|read)\b.*?\bquestions?\s*(\d{1,2})(?:\s*[-\u2013\u2014~\uFF5E]\s*(\d{1,2}))?/i;

/** 说明给出的成员题号范围上限——超过这个跨度多半是把别的数字误读成了范围，只取起始题号。 */
const MAX_INSTRUCTION_RANGE = 20;

/** 一行显式说明 → 成员题号（字符串，与 `ParsedQuestion.number` 同口径）；不是说明行时返回 `null`。 */
export function parseInstructionMembers(line: string): string[] | null {
  const match = MATERIAL_INSTRUCTION_RE.exec(line);
  if (!match?.[1]) return null;
  const from = Number.parseInt(match[1], 10);
  const to = match[2] ? Number.parseInt(match[2], 10) : from;
  if (to < from || to - from > MAX_INSTRUCTION_RANGE) return [String(from)];
  const members: string[] = [];
  for (let n = from; n <= to; n++) members.push(String(n));
  return members;
}

/** `between`/`leading` 材料的最小规模（10d §三）：至少 2 行、至少 60 个非空白字符——一两句引文
 * （如 2023答案 第 2 节第 3 题前的划线句「夜大雪眠觉开室命酌酒四望皎然」）不当材料。 */
export const MIN_MATERIAL_LINES = 2;
export const MIN_MATERIAL_CHARS = 60;

export function isSubstantialMaterial(texts: readonly string[]): boolean {
  const nonBlank = texts.filter((text) => text.trim().length > 0);
  const chars = nonBlank.reduce((n, text) => n + text.replace(/\s+/g, "").length, 0);
  return nonBlank.length >= MIN_MATERIAL_LINES && chars >= MIN_MATERIAL_CHARS;
}

// ── 版式信号 ─────────────────────────────────────────────────

function lineHeight(span: LineSpan): number | null {
  if (span.yTop === undefined || span.yBottom === undefined) return null;
  return span.yBottom - span.yTop;
}

/** 同一页上下两行之间的空白（后一行行顶 - 前一行行底）；跨页或缺行高时为 `null`。 */
function verticalGap(prev: LineSpan, next: LineSpan): number | null {
  if (prev.pageNumber !== next.pageNumber) return null;
  if (prev.yBottom === undefined || next.yTop === undefined) return null;
  return next.yTop - prev.yBottom;
}

/** 两行字号相差不到这个比例算同一字号。 */
const SAME_SIZE_TOLERANCE = 0.12;
/** 段内行距不超过行高的这个倍数（实测段内约 0.33~0.35 倍，标签行与内容行之间约 0.9 倍）。 */
const PARAGRAPH_GAP_RATIO = 0.8;
/** 段落之间的大空白：至少是上一行行高的这个倍数（实测块间约 2.6~3.3 倍，解析区内最多约 1 倍）。 */
const BREAK_GAP_RATIO = 2;
/** 首行缩进：段首行比段内下一行右移至少这么多（百分比单位；实测约 3.5~4）。 */
const FIRST_LINE_INDENT = 1.5;
/** 「与解析区不像」：行高相差至少这个比例，或正文左边界相差至少 `STYLE_X_DELTA`。 */
const STYLE_SIZE_DELTA = 0.1;
const STYLE_X_DELTA = 1;

/** 上下两行是否在同一段里：同页、字号相同、行距小。 */
export function isSameParagraph(prev: LineSpan, next: LineSpan): boolean {
  const gap = verticalGap(prev, next);
  const a = lineHeight(prev);
  const b = lineHeight(next);
  if (gap === null || a === null || b === null) return false;
  if (Math.abs(a - b) > SAME_SIZE_TOLERANCE * Math.max(a, b)) return false;
  return gap <= PARAGRAPH_GAP_RATIO * Math.max(a, b);
}

function median(values: readonly number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((x, y) => x - y);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? (sorted[mid] ?? null) : ((sorted[mid - 1] ?? 0) + (sorted[mid] ?? 0)) / 2;
}

/**
 * 在一个题块的答案/解析区里找材料的起点（版式边界），找不到返回 -1。
 *
 * `spans[i]` 是题块第 i 行的位置（查不到时为 `null`），`isLabel(i)` 表示第 i 行是答案/解析标签行，
 * `regionStart` 是答案/解析区第一行（标签行）的下标。第 k 行（k > regionStart，非标签行）被认定为
 * 材料首行，需要同时满足：
 *
 * - **段落分隔**：与上一行同页且空白 ≥ `BREAK_GAP_RATIO` 倍上一行行高；或者第 k 行是首行缩进
 *   （比同段的下一行右移 ≥ `FIRST_LINE_INDENT`）——跨页时空白量不出来，只能靠缩进（2023答案 第 12 页
 *   页首的「王子猷居山阴…」就是这样）；
 * - **不像解析**：这一段的行高与解析区的行高中位数相差 ≥ `STYLE_SIZE_DELTA`，或正文左边界相差
 *   ≥ `STYLE_X_DELTA`。解析内部偶尔也分段，但字号、左边界与解析区一致，这一条挡住它们。
 */
export function findLayoutMaterialStart(
  spans: readonly (LineSpan | null)[],
  isLabel: (index: number) => boolean,
  regionStart: number,
): number {
  for (let k = regionStart + 1; k < spans.length; k++) {
    const cur = spans[k];
    const prev = spans[k - 1];
    if (!cur || !prev || isLabel(k)) continue;

    const regionHeights: number[] = [];
    const regionXs: number[] = [];
    for (let i = regionStart; i < k; i++) {
      const span = spans[i];
      if (!span) continue;
      const height = lineHeight(span);
      if (height !== null) regionHeights.push(height);
      regionXs.push(span.xStart);
    }
    const regionHeight = median(regionHeights);
    const curHeight = lineHeight(cur);
    const prevHeight = lineHeight(prev);
    if (regionHeight === null || curHeight === null || regionXs.length === 0) continue;

    const next = spans[k + 1] ?? null;
    const continues = next !== null && isSameParagraph(cur, next);
    const gap = verticalGap(prev, cur);
    const gapBreak = gap !== null && prevHeight !== null && gap >= BREAK_GAP_RATIO * prevHeight;
    const indentBreak = continues && next !== null && cur.xStart - next.xStart >= FIRST_LINE_INDENT;
    if (!gapBreak && !indentBreak) continue;

    const bodyX = continues && next !== null ? next.xStart : cur.xStart;
    const regionX = Math.min(...regionXs);
    const sizeDiffers = Math.abs(curHeight - regionHeight) >= STYLE_SIZE_DELTA * regionHeight;
    const xDiffers = Math.abs(bodyX - regionX) >= STYLE_X_DELTA;
    if (sizeDiffers || xDiffers) return k;
  }
  return -1;
}

/** 显式说明行所在段落的第一行：从说明行往上走，只要上一行与它同段（且不是标签行 / 不越过 `floor`）
 * 就并进来——2022答案 的说明跨了两行（「The country of Thailand has many festivals. Get to know about
 * some of them，and choose the best answer to Question 11-15.」）。没有行位置时就从说明行本身开始。 */
export function paragraphStartOf(
  spans: readonly (LineSpan | null)[],
  isLabel: (index: number) => boolean,
  index: number,
  floor: number,
): number {
  let start = index;
  while (start - 1 >= floor) {
    const prev = spans[start - 1];
    const cur = spans[start];
    if (!prev || !cur || isLabel(start - 1) || !isSameParagraph(prev, cur)) break;
    start -= 1;
  }
  return start;
}

// ── 成员推断 ─────────────────────────────────────────────────

/** 材料正文里的编号空格「25._________」「27.___」——完形填空的成员就是这些编号（2022答案 第 11 页
 * 「Read the following news and choose the right words to fill in the blanks.」后面的短文实测）。 */
const NUMBERED_BLANK_RE = /(\d{1,2})\s*[.\uFF0E]\s*_{2,}/g;

/** 材料正文里编号空格的题号（去重、按出现顺序）；没有就返回空数组。 */
export function blankMemberNumbers(content: string): string[] {
  const numbers: string[] = [];
  for (const match of content.matchAll(NUMBERED_BLANK_RE)) {
    const number = match[1];
    if (number && !numbers.includes(String(Number.parseInt(number, 10)))) {
      numbers.push(String(Number.parseInt(number, 10)));
    }
  }
  return numbers;
}

/** 题干里「指向前文」的说法——「文中的“先主”指的是谁」「关于选文下列说法」「对划线句子理解正确的是」
 * 这类题往往一个字都不引材料原文，但显然是材料的小题（2020/2022/2023答案 第 2 节实测）。 */
const MATERIAL_REFERENCE_RE =
  /文中|文章|选文|上文|本文|文段|原文|短文|选段|语段|这篇|这首|这段|作文|划线|画线|材料|\bpassage\b|\bthe (?:text|story|article|news|poster)\b/i;

const CJK_RUN_RE = /[\u4e00-\u9fff]+/g;
const LATIN_WORD_RE = /[a-z]{6,}/g;

function cjkTrigrams(text: string): Set<string> {
  const grams = new Set<string>();
  for (const run of text.match(CJK_RUN_RE) ?? []) {
    for (let i = 0; i + 3 <= run.length; i++) grams.add(run.slice(i, i + 3));
  }
  return grams;
}

/**
 * 一道题（题干 + 选项）与材料正文是否有共同内容：共享任意一个连续 3 个汉字的片段，或共享至少 2 个
 * 6 个字母以上的英文单词。用来截断「材料之后连续的题」——实测 2023答案 第 2 节：「王子猷居山阴…」之后
 * 第 1~3 题分别引到「经宿方至」「王子猷」「眠觉开室」，第 4 题（武汉小吃）、第 5 题（生活场景）一个字都
 * 不沾，成员就停在第 3 题；《小王子》之后第 6~8 题都引到「小王子」「玫瑰」，第 9 题（笔顺）不沾。
 * 截断规则只会让成员偏少（宁缺毋滥），漏掉的小题由视觉核实 `correct` 补上。
 */
export function sharesMaterialContent(material: string, question: string): boolean {
  const grams = cjkTrigrams(material);
  for (const gram of cjkTrigrams(question)) {
    if (grams.has(gram)) return true;
  }
  const words = new Set(material.toLowerCase().match(LATIN_WORD_RE) ?? []);
  let shared = 0;
  for (const word of new Set(question.toLowerCase().match(LATIN_WORD_RE) ?? [])) {
    if (words.has(word)) shared += 1;
    if (shared >= 2) return true;
  }
  return false;
}

/** 一道题与材料有关系：题干（`stem`，不含选项——选项里的「文章」多半说的是别的东西）里有指向前文的
 * 说法，或题面（`text`，题干 + 选项）与材料共享原文内容（`sharesMaterialContent`）。 */
export function isRelatedToMaterial(material: string, stem: string, text: string): boolean {
  return MATERIAL_REFERENCE_RE.test(stem) || sharesMaterialContent(material, text);
}

/**
 * 没有显式说明的材料的成员：`candidates` 是材料之后、下一则材料（或节末）之前的连续题目（题号 + 题面
 * 文字）。材料正文里有编号空格（完形填空）时，成员就是这些编号；否则从第一道候选题往后走，容忍中间夹
 * 一道看不出关系的题（「（图片题）」这类短题干），连续两道都没关系就停，成员到最后一道有关系的题为止。
 * 实测：2023答案 第 2 节「王子猷居山阴…」→ 1~3（第 4、5 题是武汉小吃、生活场景），《小王子》→ 6~8
 * （第 8 题的选项引到「玫瑰」「吹嘘」）。
 */
export function inferMaterialMembers(
  material: string,
  candidates: readonly { number: string; stem: string; text: string }[],
): string[] {
  const blanks = blankMemberNumbers(material);
  if (blanks.length > 0) return blanks;
  let lastRelated = -1;
  let misses = 0;
  for (let i = 0; i < candidates.length; i++) {
    const candidate = candidates[i];
    if (!candidate) break;
    if (isRelatedToMaterial(material, candidate.stem, candidate.text)) {
      lastRelated = i;
      misses = 0;
    } else {
      misses += 1;
      if (misses >= 2) break;
    }
  }
  return candidates.slice(0, lastRelated + 1).map((candidate) => candidate.number);
}
