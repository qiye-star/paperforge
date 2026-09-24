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
 *
 * ## 08b 第二阶段：题号回退推断学科边界（真实基准测试暴露的更深层问题）
 *
 * 关键词锚点只能覆盖"分节标题真的以可提取文字的形式出现在文字层里"这一种情形。真实
 * 基准测试（对 `docs/pdf_test` 5 份答案卷跑真实模型）发现：2020-2023 四年的答案卷，
 * 学科分界（英语/语文/数学）完全不以任何文字形式出现在 PDF 文字层——直接搜索
 * "英语部分"/"数学部分"等字样，整份文档都不存在；对边界前后的文字项做字号/字体/
 * 坐标 dump，也没有发现任何独立的标题/装饰信号，分界大概率是纯背景色/版式设计元素。
 * 这导致这 4 份文档在关键词锚点方案下全部退化成一个 `DEFAULT_SECTION`，而视觉模型
 * （能看图）却能正确分出 3 个学科节，两条路径的交叉校验因为节标签对不上号而全盘失败
 * （`both_agree` 恒为 0%）。
 *
 * 唯一在这份真实数据上验证有效的信号是**题号回退**——`docs/rebuild/16` 已经记录了这
 * 4 份文档的题号序列都呈现"回退到一个很小的数"的规律（如 `1..24,26 → 1..24 → 1..18`），
 * 这个信号来自 `questionAnchors.ts` 早就在算的数据，零新增依赖。`findStructuralBoundaries`
 * 在关键词锚点扫描之外**始终额外**跑一遍，只在关键词锚点没有覆盖到的位置插入新节——
 * 对已经用关键词锚点识别对的 `2024答案.pdf`（6 个节全部有关键词锚点）保证零回归，
 * 因为每一次真实回退都已经被一个足够近的关键词锚点覆盖，不会被判定为"未覆盖"。
 * 结构推断出的节的学科用一个轻量内容分类器猜（英文字母占比高 → 英语，数字密度高 →
 * 数学），猜不出时用一个明确带"结构推断"字样的占位标签，不瞎猜"语文"——错误的猜测
 * 在交叉校验时会造成一次虚假的"标签一致"，比诚实地表达"不确定"更糟。
 */

import { scanQuestionAnchors } from "./questionAnchors.ts";

export interface ParsedSection {
  ordinal: number;
  label: string;
  subject: string | null;
  isQuestionSection: boolean;
  /** 这一节的起始锚点在全文里的字符偏移量——用 `sectionForOffset` 查某个位置属于哪节。 */
  startOffset: number;
  /** 这个节是靠关键词锚点直接识别，还是靠题号回退结构推断出来的——供下游（未来的
   * 后端置信度加权决策）区分"确认"与"推断"两种把握程度。可选，默认视为 `"keyword"`
   * 语义（旧调用方/测试直接构造 `ParsedSection` 字面量时不受影响）。 */
  source?: "keyword" | "structural";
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

/** 题号回退判定：新锚点题号 ≤ 这个值，且比上一个锚点小至少 `STRUCTURAL_RESET_MIN_DROP`，
 * 才算一次真正的学科回退——用 `docs/rebuild/16` 记录的真实噪声题号序列
 * （如「1, 2, 32, 12, 13, 15..18」）验证过：`32`/`12` 都不满足「≤2」，不会误触发。 */
const STRUCTURAL_RESET_MAX_NUMBER = 2;
const STRUCTURAL_RESET_MIN_DROP = 3;

/** 一次题号回退与它前面最近一个关键词锚点的最大字符间隔——小于这个距离时，认为这次
 * 回退已经有关键词锚点覆盖，不重复插入结构节。取值来自真实数据核验：分节标题行到该
 * 节第一道题的题号之间通常只有几十个字符（标题独占一行 + 换行），500 留了充分余量，
 * 已用 `2024答案.pdf`（6 个节全部有关键词锚点覆盖）验证不会产生任何多余的结构节。 */
const STRUCTURAL_KEYWORD_PROXIMITY_WINDOW = 500;

/** 英文字母占比达到这个阈值即判定为英语节——统计对象是本节全部非空白字符。 */
const ENGLISH_SUBJECT_RATIO_THRESHOLD = 0.3;
/** 数字字符占比达到这个阈值即判定为数学节。 */
const MATH_SUBJECT_RATIO_THRESHOLD = 0.15;

interface StructuralBoundary {
  offset: number;
}

/**
 * 在关键词锚点扫描之外找题号回退——只在关键词锚点没有覆盖到的位置产出候选，见模块
 * docstring「08b 第二阶段」一节。`keywordOffsets` 必须是已经确认为分节锚点的偏移量
 * （即 `isSectionAnchorLabel` 过滤之后的），不是全部 `【…】` 的原始位置。
 */
function findStructuralBoundaries(text: string, keywordOffsets: readonly number[]): StructuralBoundary[] {
  const questionAnchors = scanQuestionAnchors(text);
  const boundaries: StructuralBoundary[] = [];
  for (let i = 1; i < questionAnchors.length; i++) {
    const previous = questionAnchors[i - 1];
    const current = questionAnchors[i];
    if (!previous || !current) continue;
    if (current.number > STRUCTURAL_RESET_MAX_NUMBER) continue;
    if (previous.number - current.number < STRUCTURAL_RESET_MIN_DROP) continue;

    const alreadyCoveredByKeyword = keywordOffsets.some(
      (keywordOffset) =>
        keywordOffset <= current.offset && current.offset - keywordOffset <= STRUCTURAL_KEYWORD_PROXIMITY_WINDOW,
    );
    if (alreadyCoveredByKeyword) continue;

    boundaries.push({ offset: current.offset });
  }
  return boundaries;
}

/** 结构推断分节猜不出学科时的占位标签——诚实地表达"这是靠题号回退推断出的边界，
 * 学科不确定"，好过瞎猜一个可能错误的学科名（错误的猜测会在交叉校验时制造一次虚假的
 * "标签一致"，比诚实地不知道更糟，见模块 docstring）。 */
function structuralPlaceholderLabel(ordinal: number): string {
  return `第${ordinal}节（结构推断）`;
}

/**
 * 用轻量的内容特征猜一个结构推断节的学科——英文字母占比高判英语，数字占比高判数学，
 * 两者都不明显时返回 `null`（调用方据此使用占位标签，不瞎猜"语文"）。
 */
function classifyStructuralSubject(spanText: string): string | null {
  const nonSpaceLength = spanText.replace(/\s/g, "").length;
  if (nonSpaceLength === 0) return null;

  const englishCount = (spanText.match(/[A-Za-z]/g) ?? []).length;
  if (englishCount / nonSpaceLength >= ENGLISH_SUBJECT_RATIO_THRESHOLD) return "英语";

  const digitCount = (spanText.match(/[0-9]/g) ?? []).length;
  if (digitCount / nonSpaceLength >= MATH_SUBJECT_RATIO_THRESHOLD) return "数学";

  return null;
}

/** 行首字母选项（A./B./C. 这类）——粗略但有效的"这段文字里有没有真正的题目结构"信号。
 * 只用于**开头隐式节**（全文第一个锚点之前的内容），见 `parseSections` 里的用法说明：
 * 中间的结构推断节有"题号真的回退过"这层证据支撑，开头节没有，必须多一层校验。 */
const OPTION_LINE_RE = /^[A-H][.、．]/m;

function looksLikeQuestionContent(spanText: string): boolean {
  return OPTION_LINE_RE.test(spanText);
}

type MergedAnchor =
  | { source: "keyword"; label: string; offset: number }
  | { source: "structural"; offset: number; isLeading: boolean };

export function parseSections(text: string): ParsedSection[] {
  const keywordAnchors: { label: string; offset: number }[] = [];
  const re = new RegExp(SECTION_ANCHOR_RE);
  let match: RegExpExecArray | null;
  while ((match = re.exec(text)) !== null) {
    const label = match[1];
    if (label !== undefined && isSectionAnchorLabel(label)) keywordAnchors.push({ label, offset: match.index });
  }

  const structuralBoundaries = findStructuralBoundaries(
    text,
    keywordAnchors.map((anchor) => anchor.offset),
  );

  const merged: MergedAnchor[] = [
    ...keywordAnchors.map((anchor): MergedAnchor => ({ source: "keyword", label: anchor.label, offset: anchor.offset })),
    ...structuralBoundaries.map(
      (boundary): MergedAnchor => ({ source: "structural", offset: boundary.offset, isLeading: false }),
    ),
  ].sort((a, b) => a.offset - b.offset);

  if (merged.length === 0) return [DEFAULT_SECTION];

  // 真实数据暴露的边界情形：题号回退只在"当前锚点 vs 上一个锚点"之间比较，第一个锚点
  // 永远没有"上一个"可比，因此全文第一个真正锚点之前的内容（比如 2020答案.pdf 的英语
  // 部分——它自己没有任何分节信号，只有它*之后*的语文部分开头才触发一次回退）不会被
  // 任何一个锚点覆盖到。这个缺口在纯关键词锚点方案下也一直存在（只是真实数据里关键词
  // 锚点通常紧贴文档开头，从未被真正触发过）——这里补一个隐式的开头节，覆盖
  // `[0, 第一个锚点)`，复用与结构推断节相同的内容分类逻辑。
  const firstOffset = merged[0]?.offset ?? 0;
  const leading: MergedAnchor[] =
    firstOffset > 0 ? [{ source: "structural" as const, offset: 0, isLeading: true }] : [];
  const withLeading = [...leading, ...merged];

  return withLeading.map((anchor, index) => {
    if (anchor.source === "keyword") {
      return {
        ordinal: index + 1,
        label: anchor.label,
        subject: detectSubject(anchor.label),
        isQuestionSection: !isNonQuestionLabel(anchor.label),
        startOffset: anchor.offset,
        source: "keyword",
      };
    }

    const nextOffset = withLeading[index + 1]?.offset ?? text.length;
    const spanText = text.slice(anchor.offset, nextOffset);
    const subject = classifyStructuralSubject(spanText);
    return {
      ordinal: index + 1,
      label: subject ? `${subject}部分` : structuralPlaceholderLabel(index + 1),
      subject,
      // 中间的结构推断节（真正发生过题号回退）恒为题目节；开头隐式节没有"题号回退"这层
      // 证据支撑——真实数据（2024答案.pdf）暴露过它可能只是一段用"1./2./3."编号的
      // 说明性列表（如机考流程介绍），完全没有选项，必须额外看有没有真正的选项行才能
      // 判定是不是题目节，不能无条件当作题目节。
      isQuestionSection: anchor.isLeading ? looksLikeQuestionContent(spanText) : true,
      startOffset: anchor.offset,
      source: "structural",
    };
  });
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
