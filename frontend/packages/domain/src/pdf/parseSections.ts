/**
 * 分节锚点识别——docs/rebuild/08b §3.2。锚点实测于 `docs/pdf_test`：
 * 【英语部分】【语文部分】【数学部分】【模拟题目】【正式题目】【考情汇总】。
 * 「考情汇总」这类说明性节标记为非题目节（`isQuestionSection: false`），呼应
 * `prompts.py` v5 提示词里同样口径的「考生须知」例子——本模块按关键词而不是穷举白名单
 * 判断是否为非题目节，覆盖锚点原文没有直接出现在这份实测样本里的其他说明性节名。
 *
 * 输入是 `readingOrder.ts` 重建好的整卷阅读顺序文本（多页拼接，页与页之间用调用方自己
 * 的分隔约定），本模块不关心页码——「节的页范围由相邻锚点的位置推出」这句话里的
 * 「位置」，这里用字符偏移量表达，把「偏移量 → 页码」的换算留给调用方（调用方知道
 * 每页文字的起止偏移，这里只产出偏移量本身）。
 *
 * 没有任何锚点时，整份文档退化成一个默认节（doc 原文：「没有锚点时全卷为单节」）。
 */

export interface ParsedSection {
  ordinal: number;
  label: string;
  subject: string | null;
  isQuestionSection: boolean;
  /** 这一节的起始锚点在全文里的字符偏移量——用 `sectionForOffset` 查某个位置属于哪节。 */
  startOffset: number;
}

const SECTION_ANCHOR_RE = /【([^【】]+)】/g;

/** 非题目节关键词——命中任意一个即判定 `isQuestionSection: false`。 */
const NON_QUESTION_KEYWORDS = ["考情", "须知", "说明", "汇总", "注意事项"];

/** 学科关键词，用于从锚点文本里提取 `subject`——顺序无关，取第一个命中的。 */
const SUBJECT_KEYWORDS = ["语文", "数学", "英语", "物理", "化学", "生物", "政治", "历史", "地理"];

function isNonQuestionLabel(label: string): boolean {
  return NON_QUESTION_KEYWORDS.some((keyword) => label.includes(keyword));
}

function detectSubject(label: string): string | null {
  return SUBJECT_KEYWORDS.find((subject) => label.includes(subject)) ?? null;
}

/** 全卷没有任何锚点时的兜底默认节——doc 原文「没有锚点时全卷为单节（default）」。 */
export const DEFAULT_SECTION: ParsedSection = {
  ordinal: 1,
  label: "default",
  subject: null,
  isQuestionSection: true,
  startOffset: 0,
};

export function parseSections(text: string): ParsedSection[] {
  const anchors: { label: string; offset: number }[] = [];
  const re = new RegExp(SECTION_ANCHOR_RE);
  let match: RegExpExecArray | null;
  while ((match = re.exec(text)) !== null) {
    const label = match[1];
    if (label !== undefined) anchors.push({ label, offset: match.index });
  }

  if (anchors.length === 0) return [DEFAULT_SECTION];

  return anchors.map((anchor, index) => ({
    ordinal: index + 1,
    label: anchor.label,
    subject: detectSubject(anchor.label),
    isQuestionSection: !isNonQuestionLabel(anchor.label),
    startOffset: anchor.offset,
  }));
}

/**
 * 给定一个字符偏移量，返回它所属的节——取「起始偏移量 ≤ offset」里最靠后的那一个
 * （偏移量落在两个锚点之间，天然属于前一个锚点开启的节）。`sections` 必须非空
 * （`parseSections` 的返回值恒非空，至少有 `DEFAULT_SECTION`），空数组是调用方的编程错误。
 */
export function sectionForOffset(sections: readonly ParsedSection[], offset: number): ParsedSection {
  const first = sections[0];
  if (!first) throw new Error("sectionForOffset 需要至少一个节");
  let current = first;
  for (const section of sections) {
    if (section.startOffset <= offset) current = section;
    else break;
  }
  return current;
}
