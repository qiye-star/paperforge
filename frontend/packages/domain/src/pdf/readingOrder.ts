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
 *
 * ## 08b 第二阶段：位置信息不再在这里被丢弃
 *
 * `reconstructReadingOrder()` 只返回拼好的纯字符串，导致 `extractImages.ts` 精确算出的
 * 图片坐标没有下游能用（题目归属哪张图完全推不出来）。`reconstructReadingOrderDetailed()`
 * 额外返回每一行的 y/x 范围与它在整段文字里的起始偏移量——`parseQuestions.ts` 用这份
 * 数据给每道题算出页内跨度，`associateImages.ts` 再拿这份跨度把图片按坐标归属到题目
 * （见这两个模块）。`reconstructReadingOrder()` 保留原有签名/行为不变（用新函数实现），
 * 所有既有调用方与测试不受影响。
 *
 * ## 10d：页眉页脚不再按「短 + 靠边」剔除
 *
 * 早先的规则是「落在页面上下 5% 以内、且不超过 6 个字」就当页眉页脚扔掉。对 10 份真卷逐页核对：
 * 这个区域里**一条真正的页眉页脚都没有**，被扔掉的 33 行全是正文——选项（2021答案 第 7 页页首的
 * 「B.dog」，导致第 21 题只剩 A/C/D）、「正确答案:」「答案解析：」标签、「分值3分」、单独一行的答案
 * 「A」。现在分两层：
 *
 * 1. **逐页**（本函数）：只剔除边距里整行是页码形状的行（`isPageNumberLine`：「1 / 25」「第 3 页」
 *    「第3页 共25页」「- 3 -」「Page 3 of 25」，以及页面最底部单独的数字）。逐页上送的 `pages.text_layer`
 *    在渲染每一页时就发出去了，看不到别的页，只能做到这一层。
 * 2. **整卷**（`removeRepeatedPageFurniture`，由 `textLayerDocument.ts::assembleTextLayerPages` 在拼整卷
 *    文本时调用）：在页面上下外缘、同一高度、去掉数字后同一文字、出现在足够多页上的行——跑页眉、
 *    「N/27」式页码（2024 两份卷在页面 91% 高度处，不在 5% 边距里，旧规则根本没剔掉，21 道题的解析 /
 *    选项里混进了「16/27」）。
 */

import { ptXToPercent, ptYToPercent } from "./coords.ts";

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

/** 阅读顺序重建后的一行——`y`/`xStart`/`xEnd` 是 0-100 百分比坐标（原点左上，y 向下，
 * 与 `extractImages.ts::PercentBox`/后端 `ParsedImage` 同一套坐标系，见 `coords.ts`）。
 * 不用 PDF 原生 pt 坐标，是因为 `associateImages.ts` 要拿这里的行位置去和
 * `extractImages.ts` 算出的图片坐标直接比较——两者一旦落在不同坐标系，比较结果会
 * 静默错位，见 `coords.ts` 模块说明。`startOffset` 是这一行在 `ReadingOrderResult.text`
 * 里的起始字符偏移量。
 *
 * `y` 是这一行（最靠上那个 item 的）**基线**，不是行顶——08b 起 `QuestionSpan`/图片归属一直按它比较，
 * 保持原义不动。10d §1.1 的题目框要的是字形的上下沿，另给 `yTop`/`yBottom`（同一坐标系，
 * `yTop < yBottom`），由行内各 item 的字号按 `GLYPH_ASCENT_RATIO`/`GLYPH_DESCENT_RATIO` 推出。
 * `columnXStart`/`columnXEnd` 是这一行所在栏的左右边界：单栏页恒为 0/100，两栏页是
 * 0~分栏点 / 分栏点~100——题目框的 x 范围不能越过它（10d §1.1「分栏时由 readingOrder 的分栏结果
 * 决定所在栏」）。 */
export interface PositionedLine {
  text: string;
  y: number;
  xStart: number;
  xEnd: number;
  startOffset: number;
  yTop: number;
  yBottom: number;
  columnXStart: number;
  columnXEnd: number;
}

export interface ReadingOrderResult {
  /** 与 `reconstructReadingOrder()` 的返回值逐字节相同。 */
  text: string;
  /** 与 `text` 按 `"\n"` 拆分后一一对应（顺序、剔除页眉页脚后的行数都相同）。 */
  lines: readonly PositionedLine[];
}

/** 行内聚类容差 = 字号的这个倍数（08b 文档 §3.1 步骤 2）。 */
const LINE_CLUSTER_TOLERANCE_FACTOR = 0.5;

/** 逐页页码判定：y 落在页面上/下这个比例以内才算「页边距」。 */
const HEADER_FOOTER_MARGIN_RATIO = 0.05;

/** 整行是页码的形状（边距内才认，见 `isPageNumberLine`）。 */
const PAGE_NUMBER_LINE_PATTERNS: readonly RegExp[] = [
  // 「1 / 25」「1／25」
  /^\d+\s*[/\uFF0F]\s*\d+$/,
  // 「第 3 页」「第3页 共25页」「第3页/共25页」「第3页，共25页」
  /^第\s*\d+\s*页(?:\s*[,\uFF0C/\uFF0F]?\s*共\s*\d+\s*页)?$/,
  // 「共25页 第3页」
  /^共\s*\d+\s*页\s*[,\uFF0C/\uFF0F]?\s*第\s*\d+\s*页$/,
  // 「- 3 -」「— 3 —」
  /^[-\u2013\u2014]\s*\d+\s*[-\u2013\u2014]$/,
  // 「Page 3」「Page 3 of 25」
  /^page\s*\d+(?:\s*(?:of|\/)\s*\d+)?$/i,
];

/** 页面最底部单独一个数字（页码），只在下边距里认。 */
const BARE_PAGE_NUMBER_RE = /^\d{1,3}$/;

/** 分栏判定：间隙需超过页宽的这个比例，才认为是栏间空隙而不是行内正常词距。 */
const COLUMN_GAP_RATIO = 0.08;

/** 字形上沿 / 下沿到基线的距离 = 字号（`TextItem.height`）的这两个倍数。`TextItem` 只给基线
 * 原点与字号，不给字形包围盒；5 份真卷渲染后逐 item 量墨迹实测：汉字上沿约 0.83 倍字号、拉丁
 * 大写约 0.72，下沿（g/p/y 的尾巴、汉字）最多约 0.20。取略大的 0.86/0.2 保证框能罩住整行墨迹；
 * `getTextContent().styles` 里的字体 ascent（1.06 左右）含行距留白，照它取会让相邻题的框明显重叠。 */
const GLYPH_ASCENT_RATIO = 0.86;
const GLYPH_DESCENT_RATIO = 0.2;

interface PositionedItem {
  readonly item: TextItemLike;
  readonly x: number;
  readonly y: number;
  readonly fontSize: number;
}

/** 一段连续、不跨越栏间隙的文字——同一行带按最大间隙拆分后的最小单位。`top`/`bottom` 是这段
 * 文字字形的上下沿（pt，原点左下，所以 `top > bottom`），见 `GLYPH_ASCENT_RATIO`。 */
interface Segment {
  readonly startX: number;
  readonly endX: number;
  readonly text: string;
  readonly top: number;
  readonly bottom: number;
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

/** 一个 item 的字高：优先用 pdf.js 给的 `height`（真卷里恒等于字号），缺省/为 0 时退回变换矩阵
 * 推出的字号——两者都只用来估算字形上下沿，见 `GLYPH_ASCENT_RATIO`。 */
function glyphHeightOf(p: PositionedItem): number {
  return p.item.height > 0 ? p.item.height : p.fontSize;
}

function toSegment(group: readonly PositionedItem[]): Segment {
  const first = group[0];
  const endX = group.reduce((max, p) => Math.max(max, p.x + p.item.width), first ? first.x : 0);
  const top = group.reduce((max, p) => Math.max(max, p.y + glyphHeightOf(p) * GLYPH_ASCENT_RATIO), -Infinity);
  const bottom = group.reduce((min, p) => Math.min(min, p.y - glyphHeightOf(p) * GLYPH_DESCENT_RATIO), Infinity);
  return {
    startX: first ? first.x : 0,
    endX,
    text: group.map((p) => p.item.str).join(""),
    top: Number.isFinite(top) ? top : 0,
    bottom: Number.isFinite(bottom) ? bottom : 0,
  };
}

/** 逐页剔除的唯一依据：落在上下边距里、整行是页码形状（见模块说明「10d」一节）。不再看长短——边距里的
 * 「B.dog」「正确答案:」「分值3分」都是正文。`y` 是 PDF 原生基线（原点左下）。 */
export function isPageNumberLine(text: string, y: number, pageHeight: number): boolean {
  const nearTop = y >= pageHeight * (1 - HEADER_FOOTER_MARGIN_RATIO);
  const nearBottom = y <= pageHeight * HEADER_FOOTER_MARGIN_RATIO;
  if (!nearTop && !nearBottom) return false;
  const trimmed = text.trim();
  if (PAGE_NUMBER_LINE_PATTERNS.some((re) => re.test(trimmed))) return true;
  return nearBottom && BARE_PAGE_NUMBER_RE.test(trimmed);
}

function median(values: readonly number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) return sorted[mid] ?? 0;
  return ((sorted[mid - 1] ?? 0) + (sorted[mid] ?? 0)) / 2;
}

/** 一条被拆开的行带只需要重复出现这么多次，才有资格被当成两栏版式的候选证据——单独
 * 一条行带内部间距偶然偏大，不足以推翻"全页单栏"的默认判断（见模块顶部说明）。这只是
 * 两个判据里的第一个、也是较弱的一个（下面 `MIN_SPLIT_BAND_RATIO` 才是真正的判据），
 * 单独满足这一条不足以判定两栏——见该常量的说明。 */
const MIN_RECURRING_SPLIT_BANDS = 2;

/** 两栏版式判定的真正判据：出现过拆分的行带，必须占全页行带总数的这个比例以上。
 *
 * 08b 第二阶段真实基准测试踩到的坑：`MIN_RECURRING_SPLIT_BANDS`（只看绝对次数）
 * 单独作为判据太弱——对 5 份真实答案卷共 120 页整体扫描，纯单栏页面里"偶然出现
 * 一次较宽间距"的行带占比最高也只到 44%（`2021答案.pdf` 第 11 页，一段选项前有
 * 统一缩进、恰好在同一个 x 附近反复出现宽间距，但整页仍是单栏），而真正的两栏版式
 * 应该让绝大多数行带（正文主体逐行）都在同一个缺口处被拆开。取 0.5 这个安全边界——
 * 明显高于观测到的最坏单栏噪声（44%），也明显低于真两栏版式的预期占比，两条判据
 * 必须同时满足才判定为两栏，任何一条不满足就退回单栏、按整页 y 顺序原样拼接
 * （这正是本次要修的 bug：此前只看次数，120 页里 91 页被误判成两栏，导致同一页面
 * 里互不相干的题目内容被从物理上完全不相关的位置拼接到一起，例如某道数学题的题干
 * 被从中间截断，中间插入了另一道无关题目的解析文字）。 */
const MIN_SPLIT_BAND_RATIO = 0.5;

interface RawLine {
  text: string;
  y: number;
  xStart: number;
  xEnd: number;
  top: number;
  bottom: number;
  columnXStart: number;
  columnXEnd: number;
}

/** 把已经按最终阅读顺序排好的行数组，拼成 `ReadingOrderResult`——`startOffset` 依赖
 * 行与行之间恰好用一个 `"\n"` 连接这件事，两处（`text` 拼接、`startOffset` 计算）
 * 必须用同一个分隔符，因此放在同一个函数里算，不让两处各自维护一份"怎么拼"的假设。
 * `rawLines` 里的 y/xStart/xEnd 是 PDF 原生 pt 坐标（内部聚类/分栏运算全程用 pt，
 * 不引入不必要的换算），在这里、也只在这里转换成 `PositionedLine` 对外承诺的百分比
 * 坐标（见该接口的说明）——`toPercentBox`/这里共用 `coords.ts`，两处换算永远一致。 */
function toResult(rawLines: readonly RawLine[], pageWidth: number, pageHeight: number): ReadingOrderResult {
  const lines: PositionedLine[] = [];
  let offset = 0;
  for (const raw of rawLines) {
    lines.push({
      text: raw.text,
      y: ptYToPercent(raw.y, pageHeight),
      xStart: ptXToPercent(raw.xStart, pageWidth),
      xEnd: ptXToPercent(raw.xEnd, pageWidth),
      startOffset: offset,
      // pt 的 y 向上增长：字形上沿（pt 值更大）换算后反而是更小的百分比。
      yTop: ptYToPercent(raw.top, pageHeight),
      yBottom: ptYToPercent(raw.bottom, pageHeight),
      columnXStart: ptXToPercent(raw.columnXStart, pageWidth),
      columnXEnd: ptXToPercent(raw.columnXEnd, pageWidth),
    });
    offset += raw.text.length + 1; // +1 补回下面 join("\n") 吃掉的换行符
  }
  return { text: rawLines.map((l) => l.text).join("\n"), lines };
}

/**
 * 重建一页的阅读顺序，返回按阅读顺序拼接的纯文本、以及每一行的位置信息——见模块顶部
 * 「08b 第二阶段」一节。`reconstructReadingOrder()` 是这个函数的一个瘦包装，只取
 * `.text`，行为与改动前逐字节相同。
 */
export function reconstructReadingOrderDetailed(
  items: readonly TextItemLike[],
  options: ReadingOrderOptions,
): ReadingOrderResult {
  const positioned = toPositioned(items);
  if (positioned.length === 0) return { text: "", lines: [] };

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

  const isTwoColumn =
    splitCandidates.length >= MIN_RECURRING_SPLIT_BANDS &&
    splitCandidates.length >= bands.length * MIN_SPLIT_BAND_RATIO;

  if (!isTwoColumn) {
    // 全页单栏——把每条行带重新拼成一整行，撤销 splitByGap 可能做出的单次误判性拆分
    // （偶然一条行带内部间距偏大，不构成分栏证据，见模块顶部说明）。
    const rawLines: RawLine[] = bandSegments
      .map((b) => ({
        y: b.y,
        text: b.segments.map((s) => s.text).join(""),
        xStart: b.segments[0]?.startX ?? 0,
        xEnd: b.segments.at(-1)?.endX ?? 0,
        top: Math.max(...b.segments.map((s) => s.top)),
        bottom: Math.min(...b.segments.map((s) => s.bottom)),
        columnXStart: 0,
        columnXEnd: options.pageWidth,
      }))
      .filter((entry) => !isPageNumberLine(entry.text, entry.y, options.pageHeight));
    return toResult(rawLines, options.pageWidth, options.pageHeight);
  }

  // 两栏版式确认——用识别出的分栏点重新归属**每一段**（不止那些恰好拆成 2 段的行带），
  // 按左栏在前、右栏在后重新排列；每一栏内部仍保持行带原有的 y 降序（从上到下）。
  const splitPoint = median(splitCandidates);
  const left: RawLine[] = [];
  const right: RawLine[] = [];
  for (const band of bandSegments) {
    for (const segment of band.segments) {
      if (isPageNumberLine(segment.text, band.y, options.pageHeight)) continue;
      const isLeft = segment.startX < splitPoint;
      const line: RawLine = {
        y: band.y,
        text: segment.text,
        xStart: segment.startX,
        xEnd: segment.endX,
        top: segment.top,
        bottom: segment.bottom,
        columnXStart: isLeft ? 0 : splitPoint,
        columnXEnd: isLeft ? splitPoint : options.pageWidth,
      };
      (isLeft ? left : right).push(line);
    }
  }
  return toResult([...left, ...right], options.pageWidth, options.pageHeight);
}

/**
 * 重建一页的阅读顺序，返回按阅读顺序拼接的纯文本（行/段之间用换行分隔）。
 *
 * 这是路径 A 唯一对外暴露的入口——`parseSections.ts`/`parseQuestions.ts` 都消费这个
 * 函数的输出，不直接碰 `TextItemLike`。需要位置信息的调用方改用
 * `reconstructReadingOrderDetailed()`。
 */
export function reconstructReadingOrder(items: readonly TextItemLike[], options: ReadingOrderOptions): string {
  return reconstructReadingOrderDetailed(items, options).text;
}

// ── 整卷：重复出现的页眉页脚 ─────────────────────────────────

/** 一页阅读顺序重建的结果（`reconstructReadingOrderDetailed` 的输出加上页码）。 */
export interface ReadingOrderPage {
  pageNumber: number;
  text: string;
  lines: readonly PositionedLine[];
}

/** 页眉页脚只在页面上下外缘找：行顶在上方这个百分比以内，或在下方这个百分比以内（2024 两份卷的
 * 「N/27」页码在 91.3% 处）。 */
const FURNITURE_BAND_PERCENT = 12;
/** 「同一高度」：两页上的行顶相差不超过这么多（百分比）。 */
const FURNITURE_Y_TOLERANCE = 1;
/** 至少出现在这么多页上、且至少占全卷页数的这个比例，才算页眉页脚。
 *
 * 不用「≥ 2 页」：10 份真卷里，去掉数字后同一文字、同一高度恰好出现在 2 页上的全是正文——
 * 「Read the following passage and choose the best answer to Question 25-27.」与「…28-30.」都在
 * 2023答案 第 10、11 页页首 3.66% 处，「D.270」「D.2.7」、「分值3分」「分值4分」、「答案解析：」同理。
 * 真正的页眉页脚几乎每页都有（2024答案 27 页全有），所以门槛取「≥ 3 页且 ≥ 半数页」。代价是 2 页的
 * 文档认不出重复页眉（页码形状仍由 `isPageNumberLine` 逐页剔除）。 */
const FURNITURE_MIN_PAGES = 3;
const FURNITURE_MIN_PAGE_RATIO = 0.5;

/** 文字在各页上不完全相同（只是数字不同）时，还要像页码：去掉数字后剩下的只能是页码用字（「/」「-」
 * 「第」「页」「共」「page」「of」与标点），且每页的第一个数字 = 页码 + 同一个常数。否则「1.第1题题干」
 * 「2.第2题题干」这类只差数字的正文碰巧落在各页同一高度，也会被当成页码。 */
const PAGE_NUMBER_KEY_RE =
  /^(?:[/\uFF0F\-\u2013\u2014|,\uFF0C.\uFF0E:\uFF1A()\uFF08\uFF09~]|第|页|共|page|of|p)*$/i;

/** 比较用的文字：去掉数字（页码）、空白，统一小写。 */
function furnitureKey(text: string): string {
  return text.replace(/\d+/g, "").replace(/\s+/g, "").toLowerCase();
}

function inFurnitureBand(line: PositionedLine): boolean {
  return line.yTop <= FURNITURE_BAND_PERCENT || line.yTop >= 100 - FURNITURE_BAND_PERCENT;
}

/**
 * 整卷剔除重复的页眉页脚（见模块说明「10d」一节）：落在上下外缘（`FURNITURE_BAND_PERCENT`）、去掉数字后
 * 文字相同、行顶高度相近（`FURNITURE_Y_TOLERANCE`）的行，出现在 ≥ `FURNITURE_MIN_PAGES` 页且 ≥ 全卷
 * `FURNITURE_MIN_PAGE_RATIO` 的页上，并且要么每页原文完全相同（跑页眉），要么像页码（去掉数字后很短、
 * 数字随页码同步递增，见 `PAGE_NUMBER_KEY_RE`），就从每一页里删掉；删掉之后重新拼每页的 `text`、重算 `startOffset`
 * （与 `reconstructReadingOrderDetailed` 同一约定：行与行之间一个 `"\n"`）。`removed` 列出删掉的行，便于
 * 核对。没有命中时原样返回（同一批对象）。
 */
export function removeRepeatedPageFurniture(pages: readonly ReadingOrderPage[]): {
  pages: ReadingOrderPage[];
  removed: { pageNumber: number; text: string }[];
} {
  const threshold = Math.max(FURNITURE_MIN_PAGES, Math.ceil(pages.length * FURNITURE_MIN_PAGE_RATIO));
  // 每个 key 下按行顶聚类：簇里记下出现过的页码与原文。
  interface Cluster {
    y: number;
    pages: Set<number>;
    texts: Set<string>;
    /** 每页第一个数字 - 页码（没有数字时为 null）。 */
    offsets: Set<number | null>;
  }
  const clusters = new Map<string, Cluster[]>();
  for (const page of pages) {
    for (const line of page.lines) {
      if (!inFurnitureBand(line)) continue;
      const key = furnitureKey(line.text);
      const list = clusters.get(key) ?? [];
      let cluster = list.find((c) => Math.abs(c.y - line.yTop) <= FURNITURE_Y_TOLERANCE);
      if (!cluster) {
        cluster = { y: line.yTop, pages: new Set(), texts: new Set(), offsets: new Set() };
        list.push(cluster);
      }
      const firstNumber = /\d+/.exec(line.text)?.[0];
      cluster.pages.add(page.pageNumber);
      cluster.texts.add(line.text.trim());
      cluster.offsets.add(firstNumber === undefined ? null : Number.parseInt(firstNumber, 10) - page.pageNumber);
      clusters.set(key, list);
    }
  }
  const qualifies = (key: string, cluster: Cluster): boolean => {
    if (cluster.pages.size < threshold) return false;
    // 每页完全相同：跑页眉 / 卷首标题横幅。
    if (cluster.texts.size === 1) return true;
    // 只是数字不同：得像页码（见 `PAGE_NUMBER_KEY_RE`）。
    const [offset] = [...cluster.offsets];
    return PAGE_NUMBER_KEY_RE.test(key) && cluster.offsets.size === 1 && offset !== null;
  };
  const isFurniture = (line: PositionedLine): boolean => {
    if (!inFurnitureBand(line)) return false;
    const key = furnitureKey(line.text);
    const cluster = clusters.get(key)?.find((c) => Math.abs(c.y - line.yTop) <= FURNITURE_Y_TOLERANCE);
    return cluster !== undefined && qualifies(key, cluster);
  };

  const removed: { pageNumber: number; text: string }[] = [];
  const cleaned = pages.map((page) => {
    if (!page.lines.some(isFurniture)) return page;
    const kept: PositionedLine[] = [];
    let offset = 0;
    for (const line of page.lines) {
      if (isFurniture(line)) {
        removed.push({ pageNumber: page.pageNumber, text: line.text });
        continue;
      }
      kept.push({ ...line, startOffset: offset });
      offset += line.text.length + 1;
    }
    return { pageNumber: page.pageNumber, text: kept.map((line) => line.text).join("\n"), lines: kept };
  });
  return { pages: cleaned, removed };
}
