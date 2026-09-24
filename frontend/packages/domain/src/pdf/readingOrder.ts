/**
 * 阅读顺序重建——docs/rebuild/08b §3.1：`page.getTextContent()` 返回的 text items 带
 * transform 矩阵，是**绘制顺序**不是阅读顺序。本模块把散乱的 items 重建成人能读的顺序：
 * 按 y 聚类成行 → 行内按 x 升序 → 检测分栏并按列独立成序 → 剔除页眉页脚。
 *
 * 只依赖 pdf.js `TextItem` 的形状（`str`/`transform`/`width`/`height`），不 import
 * `pdfjs-dist` 本身——`@jianti/domain` 不允许运行时依赖框架/IO，`pdfjs-dist` 的加载与
 * `getTextContent()` 调用是调用方（未来教师端上传流程）的职责。
 *
 * ## 分栏检测必须在「同一 y 高度」这一层面做，不能在已经合并好的整行上做
 *
 * 两栏版式里，左右两栏同一行文字往往落在几乎相同的 y——如果先无视 x 把同一 y 的全部
 * items 合并成一行，左右两栏的内容会被焊在一起，行的「起始 x」永远是左栏那个，后续
 * 分栏检测拿不到中间那道缺口。因此聚类分两步：先按 y 分「物理行带」，每条行带内部再按
 * x 的最大间隙拆成若干段（`splitByGap`）——同一行带真正跨栏时会在这一步被拆开；不跨栏
 * 时退化成一段，等价于旧的整行拼接。
 *
 * ## 控制字符必须在读到 `TextItem.str` 的第一时间剔除
 *
 * 真实数据踩过的坑：`2020答案.pdf` 第 13 页用不可见字形当选项复选框占位符，pdf.js
 * `getTextContent()` 把它们的码位（十进制 0，即 NUL）原样读进 `str`，混进「A.A」这类
 * 选项文字前面。这类字符对阅读文本毫无意义，且 NUL 传到后端存进 PostgreSQL JSONB 列时
 * 会直接报错（`UntranslatableCharacterError`）——必须在这里（唯一读取 `TextItem.str`
 * 原始值的地方）就地剔除，不能指望下游每一层自己防御。`isStrippableControlCode` 用数值
 * 码位比较而不是正则的转义序列——控制字符本身在源码里既不可见也难以正确输入/复核，
 * 数值比较不依赖任何字符字面量。
 */

/** pdf.js `TextItem` 的最小形状——`transform` 是 PDF 变换矩阵 `[a, b, c, d, e, f]`。 */
export interface TextItemLike {
  str: string;
  transform: [number, number, number, number, number, number];
  width: number;
  height: number;
}

export interface ReadingOrderOptions {
  pageWidth: number;
  pageHeight: number;
}

/** 行内聚类容差 = 字号的这个倍数（08b 文档 §3.1 步骤 2）。 */
const LINE_CLUSTER_TOLERANCE_FACTOR = 0.5;

/** 页眉页脚判定：y 落在页面上/下这个比例以内才算「页边距」。 */
const HEADER_FOOTER_MARGIN_RATIO = 0.05;

/** 页边距内还要满足「很短」才剔除——避免把边距附近的正文误杀。 */
const HEADER_FOOTER_MAX_LENGTH = 6;

/** 页码类页脚的典型形状，如「1 / 25」「1／25」。 */
const PAGE_NUMBER_FOOTER_RE = /^\d+\s*[/／]\s*\d+$/;

/** 分栏判定：间隙需超过页宽的这个比例，才认为是栏间空隙而不是行内正常词距。 */
const COLUMN_GAP_RATIO = 0.08;

interface PositionedItem {
  readonly item: TextItemLike;
  readonly x: number;
  readonly y: number;
  readonly fontSize: number;
}

/** 一段连续、不跨越栏间隙的文字——同一行带按最大间隙拆分后的最小单位。 */
interface Segment {
  readonly startX: number;
  readonly text: string;
}

/** 制表符/换行/回车（10 进制 9/10/13）是合法空白，不剔除；其余 C0 控制字符与 DEL（127）
 * 一律剔除——见模块顶部说明。 */
function isStrippableControlCode(code: number): boolean {
  if (code === 9 || code === 10 || code === 13) return false;
  return (code >= 0 && code <= 31) || code === 127;
}

function sanitize(text: string): string {
  let result = "";
  for (const ch of text) {
    if (!isStrippableControlCode(ch.codePointAt(0) ?? 0)) result += ch;
  }
  return result;
}

function fontSizeOf(item: TextItemLike): number {
  // 字号取变换矩阵的「垂直」缩放分量——item.transform 是 [a,b,c,d,e,f]，(c,d) 那一列
  // 描述文字基线方向上的缩放，模长即近似字号。退化矩阵（c=d=0，理论上不该出现）时给一个
  // 非零下限，避免容差算成 0 导致每个字都各自成一行。
  return Math.hypot(item.transform[2], item.transform[3]) || 1;
}

function toPositioned(items: readonly TextItemLike[]): PositionedItem[] {
  return items
    .map((item) => ({ ...item, str: sanitize(item.str) }))
    .filter((item) => item.str.trim().length > 0)
    .map((item) => ({ item, x: item.transform[4], y: item.transform[5], fontSize: fontSizeOf(item) }));
}

/** 按 y 聚类成「物理行带」——PDF 坐标 y 向上增长，页面顶部 y 最大，故按 y 降序遍历。 */
function clusterBands(positioned: readonly PositionedItem[]): PositionedItem[][] {
  const sorted = [...positioned].sort((a, b) => b.y - a.y);
  const bands: PositionedItem[][] = [];
  for (const p of sorted) {
    const current = bands.at(-1);
    const anchor = current?.[0];
    if (current && anchor) {
      const tolerance = Math.max(anchor.fontSize, p.fontSize) * LINE_CLUSTER_TOLERANCE_FACTOR;
      if (Math.abs(anchor.y - p.y) <= tolerance) {
        current.push(p);
        continue;
      }
    }
    bands.push([p]);
  }
  return bands;
}

/**
 * 把一条行带按 x 的最大间隙拆成若干段——间隙超过 `gapThreshold` 才切开，否则整条行带
 * 就是一段（单栏场景的退化情形）。段内按 x 升序拼接文字。
 */
function splitByGap(band: readonly PositionedItem[], gapThreshold: number): Segment[] {
  const sorted = [...band].sort((a, b) => a.x - b.x);
  const segments: Segment[] = [];
  let current: PositionedItem[] = [];
  for (const p of sorted) {
    const prev = current.at(-1);
    if (prev && p.x - prev.x > gapThreshold) {
      segments.push(toSegment(current));
      current = [];
    }
    current.push(p);
  }
  if (current.length > 0) segments.push(toSegment(current));
  return segments;
}

function toSegment(group: readonly PositionedItem[]): Segment {
  const first = group[0];
  return { startX: first ? first.x : 0, text: group.map((p) => p.item.str).join("") };
}

function isHeaderOrFooterText(text: string, y: number, pageHeight: number): boolean {
  const nearTop = y >= pageHeight * (1 - HEADER_FOOTER_MARGIN_RATIO);
  const nearBottom = y <= pageHeight * HEADER_FOOTER_MARGIN_RATIO;
  if (!nearTop && !nearBottom) return false;
  return text.length <= HEADER_FOOTER_MAX_LENGTH || PAGE_NUMBER_FOOTER_RE.test(text.trim());
}

function median(values: readonly number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) return sorted[mid] ?? 0;
  return ((sorted[mid - 1] ?? 0) + (sorted[mid] ?? 0)) / 2;
}

/** 一条被拆开的行带只需要重复出现这么多次，才认定为真正的两栏版式——单独一条行带内部
 * 间距偶然偏大，不足以推翻"全页单栏"的默认判断（见模块顶部说明）。 */
const MIN_RECURRING_SPLIT_BANDS = 2;

/**
 * 重建一页的阅读顺序，返回按阅读顺序拼接的纯文本（行/段之间用换行分隔）。
 *
 * 这是路径 A 唯一对外暴露的入口——`parseSections.ts`/`parseQuestions.ts` 都消费这个
 * 函数的输出，不直接碰 `TextItemLike`。
 */
export function reconstructReadingOrder(
  items: readonly TextItemLike[],
  options: ReadingOrderOptions,
): string {
  const positioned = toPositioned(items);
  if (positioned.length === 0) return "";

  const gapThreshold = options.pageWidth * COLUMN_GAP_RATIO;
  const bands = clusterBands(positioned);

  // 每条行带各自按最大间隙拆分——真正跨栏的行带会被拆成 2 段，单栏行带退化成 1 段。
  const bandSegments = bands.map((band) => ({
    y: band[0]?.y ?? 0,
    segments: splitByGap(band, gapThreshold),
  }));

  // 候选分栏点：恰好被拆成 2 段的行带，取其唯一一次内部间隙的中点（拆成 3 段及以上
  // 大概率是版式噪声，不当作分栏证据）。
  const splitCandidates = bandSegments
    .map((b) => (b.segments.length === 2 ? b.segments : null))
    .filter((pair): pair is [Segment, Segment] => pair !== null)
    .map(([first, second]) => (first.startX + second.startX) / 2);

  const isTwoColumn = splitCandidates.length >= MIN_RECURRING_SPLIT_BANDS;

  if (!isTwoColumn) {
    // 全页单栏——把每条行带重新拼成一整行，撤销 splitByGap 可能做出的单次误判性拆分
    // （偶然一条行带内部间距偏大，不构成分栏证据，见模块顶部说明）。
    return bandSegments
      .map((b) => ({ y: b.y, text: b.segments.map((s) => s.text).join("") }))
      .filter((entry) => !isHeaderOrFooterText(entry.text, entry.y, options.pageHeight))
      .map((entry) => entry.text)
      .join("\n");
  }

  // 两栏版式确认——用识别出的分栏点重新归属**每一段**（不止那些恰好拆成 2 段的行带），
  // 按左栏在前、右栏在后重新排列；每一栏内部仍保持行带原有的 y 降序（从上到下）。
  const splitPoint = median(splitCandidates);
  const left: { y: number; text: string }[] = [];
  const right: { y: number; text: string }[] = [];
  for (const band of bandSegments) {
    for (const segment of band.segments) {
      if (isHeaderOrFooterText(segment.text, band.y, options.pageHeight)) continue;
      (segment.startX < splitPoint ? left : right).push({ y: band.y, text: segment.text });
    }
  }
  return [...left, ...right].map((entry) => entry.text).join("\n");
}
