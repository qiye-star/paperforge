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
 *
 * **真实数据踩过的坑**：`【…】` 在真实答案卷里大量用于与分节无关的场合——成语填空题的
 * 选项本身（如「【文不加点】」）、答案解析里的知识点标注（「【考点】简单应用题」）——
 * 这些出现频率远超真正的分节锚点（`2020答案.pdf` 一份文件里就有 22 处，无一是真实分节）。
 * 因此不能把任意 `【…】` 都当分节锚点，必须先过 `isSectionAnchorLabel` 的关键词白名单
 * （学科名，或「部分/题目/汇总/须知/说明/注意事项」这类节标题特有词）——真实分节锚点
 * 无一例外落在这个白名单里，而成语/知识点标注这类干扰项都不含这些词。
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

/**
 * 节标题特有词——不含学科名的锚点（如「模拟题目」「正式题目」）靠这些词识别。
 * 与 `NON_QUESTION_KEYWORDS` 有重叠（「汇总」等词本身就是节标题特有词），故意如此。
 *
 * 注意：不能用裸「题目」——真实数据（`2024答案.pdf`）里单个「【题目】」被当作某一类
 * 阅读理解题自己的题干前缀反复出现（与「【古文阅读】」「【名著阅读】」这类逐题体裁
 * 标注同一用法，跟分节完全无关），必须换成「模拟」「正式」这两个更具体的词，只有
 * 跟「题目」组合成「模拟题目」「正式题目」时才是真正的分节锚点。
 */
const SECTION_TITLE_KEYWORDS = ["部分", "模拟", "正式", ...NON_QUESTION_KEYWORDS];

/**
 * 判断一段 `【…】` 括起来的文本是不是真正的分节锚点——见上方注释里 `2020答案.pdf`
 * 的真实反例（成语/知识点标注也会被方括号包住，但都不含下面任何一个关键词）。
 */
function isSectionAnchorLabel(label: string): boolean {
  return (
    SUBJECT_KEYWORDS.some((keyword) => label.includes(keyword)) ||
    SECTION_TITLE_KEYWORDS.some((keyword) => label.includes(keyword))
  );
}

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
    if (label !== undefined && isSectionAnchorLabel(label)) anchors.push({ label, offset: match.index });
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
