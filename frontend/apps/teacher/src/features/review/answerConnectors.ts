/**
 * 题框 → 答案区连线的几何 —— docs/rebuild/10e §四.3（决策 36）。
 *
 * **纯计算，不 import React。** 输入是题目（题框 `regions` + 答案区 `answerRegions`，都是 0-100 百分比、原点左上），
 * 输出按页分好的线段，`BoxOverlay` 把每页的线段画进一层 `viewBox="0 0 100 100"`、`preserveAspectRatio="none"`
 * 的 SVG——百分比坐标直接就是 SVG 用户坐标，缩放页面时线跟着框走、端点永远贴边（线宽另由
 * `vector-effect: non-scaling-stroke` 钉住）。
 *
 * 连哪两个框：
 *
 * - 终点＝答案区的**第一块**（答案区跨页时只连到它的开头）；
 * - 起点＝**不晚于**那一页的最后一段题框（题面跨页时，答案接在题面最后一段之后）；没有这样的题框（题框全在答案区
 *   之后的页上，数据异常）就不画。
 *
 * 形状是**左侧的括号形折线**：从题框左沿（竖直居中）横出到一条竖轨，沿竖轨下到答案区的高度，再横进答案区左沿。
 * 不用「题框下沿中点 → 答案区上沿中点」：真卷上答案区紧贴在题框下面，那条线实测只有 0.2% 高，等于没画（10e 验收）。
 * 竖轨在两框左沿中较靠左的那个再往左 `RAIL_GAP`，钳在 `RAIL_MIN` 以内侧。
 *
 * - 同一页：题框左沿 → 竖轨 → 答案区左沿（4 个点）。
 * - 答案区在后面的页上：题框所在页从题框左沿横出、沿竖轨连到页底，并标「↓ 第 N 页」（`continuesToPage`，标记放在竖轨上）；
 *   答案区所在页从页顶沿竖轨下来、横进答案区左沿。中间隔着的页不画。
 *
 * 颜色随题框状态（`questionBoxStatus`：绿 / 橙 / 灰），两端任一是 `auto_vision`（扫描件上模型估算的框）画虚线。
 */

import { questionBoxStatus, type QuestionBoxStatus, type ReviewQuestion } from "./reviewMachine";

/** 竖轨离两框左沿中较靠左那个的距离（百分比）。 */
export const RAIL_GAP = 1.6;
/** 竖轨离页面左边缘至少这么多（百分比），框贴着页边时线也不会画到页外。 */
export const RAIL_MIN = 0.6;
/** 「↓ 第 N 页」标记是居中定位的小圆角条，离页边太近会被裁掉一半。 */
const MARKER_MIN_X = 5;

export type ConnectorPoint = readonly [x: number, y: number];

export interface ConnectorSegment {
  /** 同一题在同一页至多一段——`questionId` 加页码即唯一。 */
  key: string;
  questionId: string;
  pageNumber: number;
  /** 折线的点（0-100 百分比，原点左上），直接给 `<polyline points>`。 */
  points: readonly ConnectorPoint[];
  status: QuestionBoxStatus;
  dashed: boolean;
  /** 非空＝这一段连到页底、答案区在第 N 页（画「↓ 第 N 页」标记）。 */
  continuesToPage: number | null;
  /** 「↓ 第 N 页」标记的横向位置（百分比）；`continuesToPage` 为空时无意义。 */
  markerX: number;
}

type ConnectorQuestion = Pick<ReviewQuestion, "id" | "regions" | "answerRegions" | "status" | "consistency">;

function railFor(...lefts: number[]): number {
  return Math.max(RAIL_MIN, Math.min(...lefts) - RAIL_GAP);
}

/** 一道题的连线（0、1 或 2 段）。 */
export function questionConnectors(question: ConnectorQuestion): ConnectorSegment[] {
  const answer = question.answerRegions[0];
  if (!answer) return [];
  let from: ConnectorQuestion["regions"][number] | undefined;
  for (const region of question.regions) {
    if (region.pageNumber <= answer.pageNumber && (!from || region.pageNumber >= from.pageNumber)) from = region;
  }
  if (!from) return [];

  const status = questionBoxStatus(question);
  const dashed = from.source === "auto_vision" || answer.source === "auto_vision";
  const fromY = from.bbox.y + from.bbox.height / 2;
  const toY = answer.bbox.y + answer.bbox.height / 2;
  const base = { questionId: question.id, status, dashed };

  if (from.pageNumber === answer.pageNumber) {
    const rail = railFor(from.bbox.x, answer.bbox.x);
    return [
      {
        ...base,
        key: `${question.id}:${answer.pageNumber}`,
        pageNumber: answer.pageNumber,
        points: [
          [from.bbox.x, fromY],
          [rail, fromY],
          [rail, toY],
          [answer.bbox.x, toY],
        ],
        continuesToPage: null,
        markerX: rail,
      },
    ];
  }
  const fromRail = railFor(from.bbox.x);
  const toRail = railFor(answer.bbox.x);
  return [
    {
      ...base,
      key: `${question.id}:${from.pageNumber}`,
      pageNumber: from.pageNumber,
      points: [
        [from.bbox.x, fromY],
        [fromRail, fromY],
        [fromRail, 100],
      ],
      continuesToPage: answer.pageNumber,
      markerX: Math.max(fromRail, MARKER_MIN_X),
    },
    {
      ...base,
      key: `${question.id}:${answer.pageNumber}`,
      pageNumber: answer.pageNumber,
      points: [
        [toRail, 0],
        [toRail, toY],
        [answer.bbox.x, toY],
      ],
      continuesToPage: null,
      markerX: toRail,
    },
  ];
}

/** `<polyline points>` 的字符串形式。 */
export function polylinePoints(points: readonly ConnectorPoint[]): string {
  return points.map(([x, y]) => `${x},${y}`).join(" ");
}

/** 全卷的连线，按页分组（页内按题目顺序）。 */
export function connectorsByPage(questions: Iterable<ConnectorQuestion>): Map<number, ConnectorSegment[]> {
  const byPage = new Map<number, ConnectorSegment[]>();
  for (const question of questions) {
    for (const segment of questionConnectors(question)) {
      const list = byPage.get(segment.pageNumber) ?? [];
      list.push(segment);
      byPage.set(segment.pageNumber, list);
    }
  }
  return byPage;
}
