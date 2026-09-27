/**
 * 题图 → 题目连线的几何 —— docs/rebuild/10e §八.2.3（决策 38）。
 *
 * **纯计算，不 import React。** 与 `answerConnectors.ts`（题框 → 答案区，画在**左侧**）同一套约定：输入 0-100 百分比、
 * 原点左上，输出按页分好的折线，`BoxOverlay` 画进同一层 `viewBox="0 0 100 100"` 的 SVG（`polyline.image-connector`，
 * 材料蓝），用 `vector-effect: non-scaling-stroke` 钉住线宽。
 *
 * 只画**已绑定**的图（`status === "bound"`），每道目标题一条：绑到题 → 那一道；绑成共用材料的图 → 材料的每道成员题
 * （`looseImageTargetQuestionIds`）。图用它的**当前**框（`looseImageCurrentBox`：题图被拖过就是拖过之后的框），拖动时
 * 连线跟着视图侧的 state 逐帧走。
 *
 * 形状是**右侧的括号形折线**——与左侧的答案区连线分开两边，一眼能分出是哪一种线：
 *
 * - 同一页：图右沿（竖直居中）横出到竖轨 → 沿竖轨到目标题框的高度 → 横进题框右沿（4 个点）。竖轨在图与本页全部目标题框
 *   的右沿中最靠右的那个再往右 `RAIL_GAP`，钳在 `100 - RAIL_MIN` 以内——同一张图连几道题时共用一条竖轨，读作一个分叉的括号。
 * - 目标题在后面的页上：图所在页从图右沿横出、沿竖轨连到页底，标「↓ 第 N 页」（N＝最近的那一页）；目标所在页从页顶沿竖轨
 *   下来、横进题框右沿。目标在前面的页上同理，连到页顶、标「↑ 第 N 页」，目标页从页底上来。中间隔着的页不画。
 * - 目标题框取：图所在页上的那段；没有就取图之后最近的一段，再没有取图之前最近的一段；题没有框就不画。
 */

import { RAIL_GAP, RAIL_MIN, type ConnectorPoint } from "./answerConnectors";
import {
  looseImageCurrentBox,
  looseImageTargetQuestionIds,
  type BBox,
  type ReviewLooseImage,
  type ReviewState,
} from "./reviewMachine";

/** 「↓ / ↑ 第 N 页」标记是居中定位的小圆角条，离右页边太近会被裁掉一半。 */
export const IMAGE_MARKER_MAX_X = 95;

export type ImageConnectorDirection = "down" | "up";

export interface ImageConnectorSegment {
  /** `(图, 题, 页)` 或 `(图, 页, 方向)` 唯一。 */
  key: string;
  looseImageId: string;
  /** 这一段连进的那道题；连到页底 / 页顶的那一段（可能同时服务好几道题）为 `null`。 */
  questionId: string | null;
  /** 这张图绑定的**全部**题——选中其中任一道时整组连线加粗。 */
  targetQuestionIds: readonly string[];
  /** 绑成的共用材料（选中材料时连线也加粗）；绑到题为 `null`。 */
  materialId: string | null;
  pageNumber: number;
  /** 折线的点（0-100 百分比，原点左上），直接给 `<polyline points>`。 */
  points: readonly ConnectorPoint[];
  /** 非空＝这一段连到页底 / 页顶，目标在第 N 页（画「↓ / ↑ 第 N 页」标记）。 */
  continuesToPage: number | null;
  direction: ImageConnectorDirection | null;
  /** 标记的横向位置（百分比），钳在 `IMAGE_MARKER_MAX_X` 以内；`continuesToPage` 为空时无意义。 */
  markerX: number;
}

type ImageConnectorState = Pick<ReviewState, "looseImages" | "looseImageOrder" | "questions" | "materials">;

interface TargetBox {
  questionId: string;
  pageNumber: number;
  bbox: BBox;
}

const right = (bbox: BBox) => bbox.x + bbox.width;
const middle = (bbox: BBox) => bbox.y + bbox.height / 2;

function railFor(...rights: number[]): number {
  return Math.min(100 - RAIL_MIN, Math.max(...rights) + RAIL_GAP);
}

/** 目标题框：图所在页上的那段 → 之后最近的一段 → 之前最近的一段（regions 已按页排好）。 */
function targetBoxFor(state: ImageConnectorState, questionId: string, imagePage: number): TargetBox | null {
  const regions = state.questions[questionId]?.regions ?? [];
  const pick =
    regions.find((region) => region.pageNumber === imagePage) ??
    regions.find((region) => region.pageNumber > imagePage) ??
    regions.filter((region) => region.pageNumber < imagePage).at(-1);
  return pick ? { questionId, pageNumber: pick.pageNumber, bbox: pick.bbox } : null;
}

/** 一张图的连线（没绑定 / 目标都没有框时为空）。 */
export function looseImageConnectors(state: ImageConnectorState, image: ReviewLooseImage): ImageConnectorSegment[] {
  if (image.status !== "bound") return [];
  const targetQuestionIds = looseImageTargetQuestionIds(state, image);
  if (targetQuestionIds.length === 0) return [];
  const { pageNumber: imagePage, bbox } = looseImageCurrentBox(state, image);
  const from: ConnectorPoint = [right(bbox), middle(bbox)];
  const base = {
    looseImageId: image.id,
    targetQuestionIds,
    materialId: image.boundQuestionId ? null : image.boundMaterialId,
  };

  const targets = targetQuestionIds.flatMap((id) => {
    const target = targetBoxFor(state, id, imagePage);
    return target ? [target] : [];
  });
  const samePage = targets.filter((target) => target.pageNumber === imagePage);
  const later = targets.filter((target) => target.pageNumber > imagePage);
  const earlier = targets.filter((target) => target.pageNumber < imagePage);

  const segments: ImageConnectorSegment[] = [];
  // 图所在页的竖轨：图与本页全部目标框的右沿中最靠右的那个再往右——连几道题共用一条。
  const rail = railFor(from[0], ...samePage.map((target) => right(target.bbox)));
  for (const target of samePage) {
    const toY = middle(target.bbox);
    segments.push({
      ...base,
      key: `${image.id}:${target.questionId}:${imagePage}`,
      questionId: target.questionId,
      pageNumber: imagePage,
      points: [from, [rail, from[1]], [rail, toY], [right(target.bbox), toY]],
      continuesToPage: null,
      direction: null,
      markerX: rail,
    });
  }

  const offPage = (group: TargetBox[], direction: ImageConnectorDirection) => {
    if (group.length === 0) return;
    const edge = direction === "down" ? 100 : 0;
    const nearest =
      direction === "down"
        ? Math.min(...group.map((target) => target.pageNumber))
        : Math.max(...group.map((target) => target.pageNumber));
    segments.push({
      ...base,
      key: `${image.id}:${imagePage}:${direction}`,
      questionId: null,
      pageNumber: imagePage,
      points: [from, [rail, from[1]], [rail, edge]],
      continuesToPage: nearest,
      direction,
      markerX: Math.min(rail, IMAGE_MARKER_MAX_X),
    });
    // 目标所在页：从页顶（目标在后面）/ 页底（目标在前面）沿竖轨进来，每页一条共用的竖轨。
    const pages = [...new Set(group.map((target) => target.pageNumber))];
    for (const page of pages) {
      const onPage = group.filter((target) => target.pageNumber === page);
      const pageRail = railFor(...onPage.map((target) => right(target.bbox)));
      const entry = 100 - edge;
      for (const target of onPage) {
        const toY = middle(target.bbox);
        segments.push({
          ...base,
          key: `${image.id}:${target.questionId}:${page}`,
          questionId: target.questionId,
          pageNumber: page,
          points: [
            [pageRail, entry],
            [pageRail, toY],
            [right(target.bbox), toY],
          ],
          continuesToPage: null,
          direction: null,
          markerX: pageRail,
        });
      }
    }
  };
  offPage(later, "down");
  offPage(earlier, "up");
  return segments;
}

/** 全卷的题图连线，按页分组（页内按图的顺序：页码 × 自上而下）。 */
export function imageConnectorsByPage(state: ImageConnectorState): Map<number, ImageConnectorSegment[]> {
  const byPage = new Map<number, ImageConnectorSegment[]>();
  for (const id of state.looseImageOrder) {
    const image = state.looseImages[id];
    if (!image) continue;
    for (const segment of looseImageConnectors(state, image)) {
      const list = byPage.get(segment.pageNumber) ?? [];
      list.push(segment);
      byPage.set(segment.pageNumber, list);
    }
  }
  return byPage;
}

/** 这组连线该不该加粗：选中了这张图、它绑定的某一道题、或它绑成的那则材料。 */
export function imageConnectorActive(
  segment: Pick<ImageConnectorSegment, "looseImageId" | "targetQuestionIds" | "materialId">,
  selection: { looseImageId: string | null; questionId: string | null; materialId: string | null },
): boolean {
  if (selection.looseImageId !== null) return segment.looseImageId === selection.looseImageId;
  if (selection.materialId !== null) return segment.materialId !== null && segment.materialId === selection.materialId;
  return selection.questionId !== null && segment.targetQuestionIds.includes(selection.questionId);
}
