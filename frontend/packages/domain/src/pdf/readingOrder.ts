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
 * 里的起始字符偏移量。 */
export interface PositionedLine {
  text: string;
  y: number;
  xStart: number;
  xEnd: number;
  startOffset: number;
}

export interface ReadingOrderResult {
  /** 与 `reconstructReadingOrder()` 的返回值逐字节相同。 */
  text: string;
  /** 与 `text` 按 `"\n"` 拆分后一一对应（顺序、剔除页眉页脚后的行数都相同）。 */
  lines: readonly PositionedLine[];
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
  readonly endX: number;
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
  const endX = group.reduce((max, p) => Math.max(max, p.x + p.item.width), first ? first.x : 0);
  return { startX: first ? first.x : 0, endX, text: group.map((p) => p.item.str).join("") };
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
      }))
      .filter((entry) => !isHeaderOrFooterText(entry.text, entry.y, options.pageHeight));
    return toResult(rawLines, options.pageWidth, options.pageHeight);
  }

  // 两栏版式确认——用识别出的分栏点重新归属**每一段**（不止那些恰好拆成 2 段的行带），
  // 按左栏在前、右栏在后重新排列；每一栏内部仍保持行带原有的 y 降序（从上到下）。
  const splitPoint = median(splitCandidates);
  const left: RawLine[] = [];
  const right: RawLine[] = [];
  for (const band of bandSegments) {
    for (const segment of band.segments) {
      if (isHeaderOrFooterText(segment.text, band.y, options.pageHeight)) continue;
      const line: RawLine = { y: band.y, text: segment.text, xStart: segment.startX, xEnd: segment.endX };
      (segment.startX < splitPoint ? left : right).push(line);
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
