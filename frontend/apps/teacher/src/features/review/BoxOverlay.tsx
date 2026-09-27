/**
 * 一页上的所有框 —— docs/plan/10 §3.1/§3.3、docs/rebuild/10 §2.3。
 *
 * 两类东西：
 *
 * - **静态框**：同页其余题目（`.question-box`，可点击选中）与其余图片资产（`.asset-box-passive`，
 *   只作视觉上下文）。它们只读、不参与拖拽。
 * - **可交互框**：当前选中题目在本页的 region（`.region-edit-box`）或选中的资产（`.asset-box`），
 *   带一个右下角缩放把手。`onPointerDown` 一律走 `beginDrag`，由页面元素 `setPointerCapture`
 *   把后续 pointermove 留在拖拽里（鼠标移出元素也不丢）。
 *
 * 组件本身**不做任何裁剪数学**——`onDragStart` 把 `DragTarget` 交给 `useDragBox`，那里再委托
 * `@jianti/domain` 的 `boxMath`。它是纯展示 + 回调，因此没有任何 Provider 依赖，可独立渲染测试。
 *
 * ## 10d §二.1 全题框线
 *
 * - 每个静态题框带**状态色**（`status-done` 绿 / `status-conflict` 橙 / `status-pending` 灰，判定见
 *   `questionBoxStatus`）与**来源**（`auto_vision` 画虚线，只用于核对）；左上角标签是
 *   题号，跨节同号时前面多一枚节简称小块（`questionBoxLabels` 算，读作「一·3」）。选中题加 `.active`（加粗），当前页上
 *   另有可拖动的 `.region-edit-box` 叠在它上面——拖拽链路原样不动。
 * - **答案区**（`answerBoxes`）只画一圈浅色细线：`<span aria-hidden>` + `pointer-events: none`，
 *   不可点、不可拖，绝不挡住下面题框的点击。
 * - **定位高亮**（`highlight`）是叠在框上的一个独立 `<span>`，`key` 用每次定位递增的 token——
 *   换 key 就是新元素，CSS 动画从头播，连续两次定位同一题也会各播一次。
 *
 * ## 10e §四
 *
 * - **待绑定图片**（`looseImageBoxes`）：`pending` 橙色虚线框、标「待绑定」；`ignored` 浅灰点线、标「已忽略」。
 *   点框＝打开它的绑定面板（`onSelectLooseImage`）。`bound` 的不在这里画——它已经是归属题 / 材料的一张图。
 * - **材料的图**（`materialAssetBoxes`）：蓝色虚线细框，点击选中那则材料（右栏的材料面板里有它的缩略图）。
 * - **答案区**标签改为「第 N 题 · 答案区」；选中题在当前页的那块答案区变成可拖的 `.answer-edit-box`（与
 *   `.region-edit-box` 同一套 `onDragStart`，目标 `kind: "answer"`），`answerSelected` 时标「Del 删除」。
 * - **连线**（`connectors`，决策 36）：每页一层 SVG，`viewBox="0 0 100 100"` + `preserveAspectRatio="none"`——
 *   百分比坐标就是用户坐标；线条 `vector-effect: non-scaling-stroke`，缩放时线宽不变。整层 `pointer-events: none`，
 *   绝不挡住框的点击。未选中题 1px / 35% 透明度，选中题 1.5px / 不透明；`auto_vision` 画虚线。答案区在后面的页上时，
 *   本页那段连到页底，页底再挂一枚「↓ 第 N 页」（HTML，不放进被拉伸的 SVG 里——文字会跟着变形）。
 *
 * ## 10e §八.2（决策 37/38）
 *
 * - **题图 → 题目连线**（`imageConnectors`）画进**同一层** SVG，但是另一个类（`polyline.image-connector`，材料蓝）、在页面
 *   **右侧**（几何见 `imageConnectors.ts`）。选中这张图 / 它绑定的某道题 / 它绑成的材料时加粗（`imageConnectorActive`），
 *   其余 1px、35%；跨页时页底 / 页顶挂「↓ / ↑ 第 N 页」（`.image-connector-marker`）。
 * - **从待绑定图片绑过来的图**（题图 `assetBoxes[].looseImageId`、材料的图 `materialAssetBoxes[].looseImageId`）点了
 *   打开那张图的绑定面板（`onSelectLooseImage`，改绑 / 解除绑定），而不是选中题图 / 材料；面板开着时它加粗。普通题图不变。
 */

import type { PointerEvent as ReactPointerEvent } from "react";
import { Crop, ImageIcon } from "lucide-react";

import { polylinePoints, type ConnectorSegment } from "./answerConnectors";
import { imageConnectorActive, type ImageConnectorSegment } from "./imageConnectors";
import type {
  BBox,
  QuestionBoxStatus,
  ReviewAssetRole,
  ReviewRegionSource,
} from "./reviewMachine";
import type { DragMode, DragTarget } from "./useDragBox";

/** 同页一道题的静态框。`regionCount` 只用来拼"跨 N 页"标签。 */
export interface StaticQuestionBox {
  questionId: string;
  number: string;
  /** 跨节同号时的节简称（`一`、`二`…，见 `questionBoxLabels`），否则 `null`。 */
  sectionTag: string | null;
  /** 所在节的标签——进 aria-label，读屏也能分清跨节同号的两道题。 */
  sectionLabel?: string;
  bbox: BBox;
  regionCount: number;
  status: QuestionBoxStatus;
  source: ReviewRegionSource;
}

/** 同页一块（不在编辑中的）答案区（「正确答案」+「答案解析」）。 */
export interface StaticAnswerBox {
  questionId: string;
  /** 同一道题在同一页至多一块，`questionId` 已唯一；留一个显式 key 以防服务端给重。 */
  key: string;
  bbox: BBox;
  /** 框上的标签，「第 N 题 · 答案区」（N 与题框标签同源，跨节同号时带节简称）。 */
  label: string;
  source: ReviewRegionSource;
}

/** 同页一张待绑定图片的框（10e）。`bound` 的不画（它已经是归属方的一张图）。 */
export interface StaticLooseImageBox {
  looseImageId: string;
  bbox: BBox;
  status: "pending" | "ignored";
}

/** 同页一张材料的图（10e 决策 34）。 */
export interface StaticMaterialAssetBox {
  assetId: string;
  materialId: string;
  bbox: BBox;
  /** 它是从这张待绑定图片绑过来的（10e §八.2.2）：点了打开绑定面板而不是材料面板。 */
  looseImageId?: string | null;
}

/** 选中题在当前页的可编辑答案区。 */
export interface EditableAnswerBox extends DragTarget {
  kind: "answer";
  label: string;
}

/** 同页一则共用材料的框（10d §三）：蓝框、标「材料」，点击选中这则材料。 */
export interface StaticMaterialBox {
  materialId: string;
  /** 同一则材料在同一页可能有多段框——key 用它。 */
  key: string;
  bbox: BBox;
  memberCount: number;
}

/** 定位高亮：框的脉冲（`bbox`）或某一高度上的横线标记（`y`）。`token` 每次定位递增。 */
export type RevealHighlight =
  | { kind: "box"; bbox: BBox; token: number }
  | { kind: "point"; y: number; token: number };

/** 同页一张图片资产的静态框。 */
export interface StaticAssetBox {
  assetId: string;
  questionId: string;
  role: ReviewAssetRole;
  bbox: BBox;
  /** 同页资产里的 1 基序号，仅用于标签文字。 */
  index: number;
  /** 它是从这张待绑定图片绑过来的（10e §八.2.2）：点了打开绑定面板（改绑）而不是选中题图。 */
  looseImageId?: string | null;
}

/** 当前正在编辑的框——决定渲染 region 编辑框还是资产编辑框。 */
export interface EditableBox extends DragTarget {
  role?: ReviewAssetRole;
}

export interface BoxOverlayProps {
  pageNumber: number;
  /** 本页所有题目的题框（含当前选中的那道，选中项加 `.active`）。 */
  questionBoxes: StaticQuestionBox[];
  /** 本页其余图片资产（不含正在编辑的那张）。 */
  assetBoxes: StaticAssetBox[];
  /** 本页不在编辑中的答案区（浅色细线，不可交互）。 */
  answerBoxes?: StaticAnswerBox[];
  /** 选中题在本页（当前页）的答案区——可拖动；没有为 `null`。 */
  editableAnswer?: EditableAnswerBox | null;
  /** 选中的是答案区（`boxMode === "answer"`）：编辑框加强、标「Del 删除」，题框那枚提示去掉「Del 删除」。 */
  answerSelected?: boolean;
  /** 本页的题框 → 答案区连线（已按「显示连线」开关过滤；关掉时传空）。 */
  connectors?: ConnectorSegment[];
  /** 本页的题图 → 题目连线（10e §八.2.3，同一个开关）。 */
  imageConnectors?: ImageConnectorSegment[];
  /** 本页的共用材料框（10d §三）。 */
  materialBoxes?: StaticMaterialBox[];
  /** 本页的材料的图（10e）。 */
  materialAssetBoxes?: StaticMaterialAssetBox[];
  /** 选中的共用材料（它的框加粗）。 */
  selectedMaterialId?: string | null;
  onSelectMaterial?: (materialId: string, pageNumber: number) => void;
  /** 本页的待绑定图片（10e §四.1）。 */
  looseImageBoxes?: StaticLooseImageBox[];
  /** 打开了绑定面板的那张（框加粗）。 */
  selectedLooseImageId?: string | null;
  onSelectLooseImage?: (looseImageId: string, pageNumber: number) => void;
  /** 本页正在播放的定位高亮；没有为 `null`。 */
  highlight?: RevealHighlight | null;
  /** 当前页正在编辑的框；不在当前页时为 `null`。 */
  editable: EditableBox | null;
  selectedQuestionId: string | null;
  onSelectQuestion: (questionId: string, pageNumber: number) => void;
  onSelectAsset: (questionId: string, assetId: string, pageNumber: number) => void;
  onDragStart: (event: ReactPointerEvent, target: DragTarget, mode: DragMode) => void;
}

const roleLabel = (role: ReviewAssetRole): string => (role === "answer" ? "答案图" : "题图");

const boxStyle = (bbox: BBox) => ({
  left: `${bbox.x}%`,
  top: `${bbox.y}%`,
  width: `${bbox.width}%`,
  height: `${bbox.height}%`,
});

/** 连线两档：选中题 1.5px 不透明，其余 1px、35% 透明度（决策 36）。 */
const CONNECTOR_STYLE = {
  active: { width: 1.5, opacity: 1 },
  idle: { width: 1, opacity: 0.35 },
} as const;

export function BoxOverlay({
  pageNumber,
  questionBoxes,
  assetBoxes,
  answerBoxes = [],
  editableAnswer = null,
  answerSelected = false,
  connectors = [],
  imageConnectors = [],
  materialBoxes = [],
  materialAssetBoxes = [],
  selectedMaterialId = null,
  onSelectMaterial,
  looseImageBoxes = [],
  selectedLooseImageId = null,
  onSelectLooseImage,
  highlight = null,
  editable,
  selectedQuestionId,
  onSelectQuestion,
  onSelectAsset,
  onDragStart,
}: BoxOverlayProps) {
  const editableIsAsset = editable?.kind === "asset";
  const imageSelection = {
    looseImageId: selectedLooseImageId,
    questionId: selectedQuestionId,
    materialId: selectedMaterialId,
  };

  return (
    <>
      {/*
        共用材料的蓝框画在题框之下（DOM 在前）：材料正文与小题在原卷上本来就是分开的区域，真有重叠时
        让题框优先被点到。
      */}
      {materialBoxes.map((box) => {
        const active = box.materialId === selectedMaterialId;
        return (
          <button
            type="button"
            key={box.key}
            className={`material-box${active ? " active" : ""}`}
            style={boxStyle(box.bbox)}
            data-material-id={box.materialId}
            aria-current={active ? "true" : undefined}
            aria-label={`共用材料（${box.memberCount} 题）范围`}
            onClick={(event) => {
              event.stopPropagation();
              onSelectMaterial?.(box.materialId, pageNumber);
            }}
          >
            <span className="material-box-label">材料 · {box.memberCount} 题</span>
          </button>
        );
      })}

      {/* 答案区画在最底层，且 pointer-events: none——它只是参照线，不许挡住题框的点击。 */}
      {answerBoxes.map((box) => {
        const active = box.questionId === selectedQuestionId;
        return (
          <span
            key={box.key}
            className={`answer-region-box${active ? " active" : ""}${
              box.source === "auto_vision" ? " source-auto-vision" : ""
            }`}
            style={boxStyle(box.bbox)}
            aria-hidden="true"
            data-answer-region-for={box.questionId}
          >
            <em>{box.label}</em>
          </span>
        );
      })}

      {/* 连线：整层不接指针事件（SVG 属性 + CSS 双保险），画在框之上、编辑框之下。 */}
      {connectors.length > 0 || imageConnectors.length > 0 ? (
        <svg
          className="answer-connectors"
          viewBox="0 0 100 100"
          preserveAspectRatio="none"
          pointerEvents="none"
          aria-hidden="true"
          focusable="false"
          data-answer-connectors
        >
          {connectors.map((segment) => {
            const active = segment.questionId === selectedQuestionId;
            const style = active ? CONNECTOR_STYLE.active : CONNECTOR_STYLE.idle;
            return (
              <polyline
                key={segment.key}
                className={`answer-connector status-${segment.status}${active ? " active" : ""}`}
                points={polylinePoints(segment.points)}
                fill="none"
                vectorEffect="non-scaling-stroke"
                strokeWidth={style.width}
                strokeOpacity={style.opacity}
                strokeDasharray={segment.dashed ? "4 3" : undefined}
                data-connector-for={segment.questionId}
              />
            );
          })}
          {imageConnectors.map((segment) => {
            const active = imageConnectorActive(segment, imageSelection);
            const style = active ? CONNECTOR_STYLE.active : CONNECTOR_STYLE.idle;
            return (
              <polyline
                key={segment.key}
                className={`image-connector${active ? " active" : ""}`}
                points={polylinePoints(segment.points)}
                fill="none"
                vectorEffect="non-scaling-stroke"
                strokeWidth={style.width}
                strokeOpacity={style.opacity}
                data-image-connector-for={segment.looseImageId}
                data-image-connector-to={segment.questionId ?? undefined}
              />
            );
          })}
        </svg>
      ) : null}
      {connectors.map((segment) =>
        segment.continuesToPage === null ? null : (
          <span
            key={`marker-${segment.key}`}
            className={`answer-connector-marker status-${segment.status}${
              segment.questionId === selectedQuestionId ? " active" : ""
            }`}
            style={{ left: `${segment.markerX}%` }}
            aria-hidden="true"
            data-connector-marker={segment.questionId}
          >
            ↓ 第 {segment.continuesToPage} 页
          </span>
        ),
      )}
      {imageConnectors.map((segment) =>
        segment.continuesToPage === null ? null : (
          <span
            key={`marker-${segment.key}`}
            className={`image-connector-marker ${segment.direction ?? "down"}${
              imageConnectorActive(segment, imageSelection) ? " active" : ""
            }`}
            style={{ left: `${segment.markerX}%` }}
            aria-hidden="true"
            data-image-connector-marker={segment.looseImageId}
          >
            {segment.direction === "up" ? "↑" : "↓"} 第 {segment.continuesToPage} 页
          </span>
        ),
      )}

      {questionBoxes.map((box) => {
        const active = box.questionId === selectedQuestionId;
        const className = [
          "question-box",
          `status-${box.status}`,
          box.source === "auto_vision" ? "source-auto-vision" : "",
          active ? "active" : "",
        ]
          .filter(Boolean)
          .join(" ");
        return (
          <button
            type="button"
            key={box.questionId}
            className={className}
            style={boxStyle(box.bbox)}
            data-question-id={box.questionId}
            data-box-status={box.status}
            data-region-source={box.source}
            onClick={(event) => {
              event.stopPropagation();
              onSelectQuestion(box.questionId, pageNumber);
            }}
            aria-label={`${box.sectionLabel ? `${box.sectionLabel} ` : ""}第 ${box.number} 题范围`}
            aria-current={active ? "true" : undefined}
          >
            <span className="question-box-label">
              {/* 节简称画成独立小块：9px 下「一·3」的「一」会被读成破折号。 */}
              {box.sectionTag ? (
                <b className="question-box-section" title={box.sectionLabel}>
                  {box.sectionTag}
                </b>
              ) : null}
              {box.number.trim()}
              {box.regionCount > 1 ? ` · 跨${box.regionCount}页` : ""}
            </span>
          </button>
        );
      })}

      {assetBoxes.map((asset) => {
        const looseImageId = asset.looseImageId ?? null;
        const active = looseImageId !== null && looseImageId === selectedLooseImageId;
        return (
          <button
            type="button"
            key={asset.assetId}
            className={`asset-box asset-box-passive role-${asset.role}${looseImageId ? " from-loose" : ""}${
              active ? " active" : ""
            }`}
            style={boxStyle(asset.bbox)}
            data-loose-bound-asset={looseImageId ?? undefined}
            aria-current={active ? "true" : undefined}
            onClick={(event) => {
              event.stopPropagation();
              if (looseImageId && onSelectLooseImage) onSelectLooseImage(looseImageId, pageNumber);
              else onSelectAsset(asset.questionId, asset.assetId, pageNumber);
            }}
            aria-label={
              looseImageId
                ? `${roleLabel(asset.role)} ${asset.index}（从待绑定图片绑定），点击修改绑定`
                : `编辑${roleLabel(asset.role)} ${asset.index}`
            }
          >
            <span>
              <ImageIcon size={11} /> {roleLabel(asset.role)} {asset.index}
            </span>
          </button>
        );
      })}

      {materialAssetBoxes.map((box) => {
        const looseImageId = box.looseImageId ?? null;
        const active = looseImageId !== null && looseImageId === selectedLooseImageId;
        return (
          <button
            type="button"
            key={box.assetId}
            className={`material-asset-box${looseImageId ? " from-loose" : ""}${active ? " active" : ""}`}
            style={boxStyle(box.bbox)}
            data-material-asset-id={box.assetId}
            data-loose-bound-asset={looseImageId ?? undefined}
            aria-current={active ? "true" : undefined}
            aria-label={looseImageId ? "共用材料的图（从待绑定图片绑定），点击修改绑定" : "共用材料的图，点击打开材料"}
            onClick={(event) => {
              event.stopPropagation();
              if (looseImageId && onSelectLooseImage) onSelectLooseImage(looseImageId, pageNumber);
              else onSelectMaterial?.(box.materialId, pageNumber);
            }}
          >
            <span>
              <ImageIcon size={11} /> 材料图
            </span>
          </button>
        );
      })}

      {looseImageBoxes.map((box) => {
        const active = box.looseImageId === selectedLooseImageId;
        return (
          <button
            type="button"
            key={box.looseImageId}
            className={`loose-image-box status-${box.status}${active ? " active" : ""}`}
            style={boxStyle(box.bbox)}
            data-loose-image-id={box.looseImageId}
            data-loose-status={box.status}
            aria-current={active ? "true" : undefined}
            aria-label={box.status === "pending" ? "待绑定图片：选择它属于哪道题" : "已忽略的图片：可撤销忽略"}
            onClick={(event) => {
              event.stopPropagation();
              onSelectLooseImage?.(box.looseImageId, pageNumber);
            }}
          >
            <span className="loose-image-label">{box.status === "pending" ? "待绑定" : "已忽略"}</span>
          </button>
        );
      })}

      {editableAnswer ? (
        <div
          className={`answer-edit-box${answerSelected ? " selected" : ""}`}
          style={boxStyle(editableAnswer.bbox)}
          data-answer-edit-for={editableAnswer.questionId}
          onPointerDown={(event) => onDragStart(event, editableAnswer, "move")}
        >
          <span>
            <Crop size={11} /> {editableAnswer.label}
            {answerSelected ? " · Del 删除" : ""}
          </span>
          <button
            type="button"
            className="resize-handle"
            onPointerDown={(event) => onDragStart(event, editableAnswer, "resize")}
            aria-label="缩放答案区"
          />
        </div>
      ) : null}

      {editable && !editableIsAsset ? (
        <div
          className="region-edit-box"
          style={boxStyle(editable.bbox)}
          onPointerDown={(event) => onDragStart(event, editable, "move")}
        >
          <span>
            <Crop size={11} /> 拖动题框{answerSelected ? "" : " · Del 删除"}
          </span>
          <button
            type="button"
            className="resize-handle"
            onPointerDown={(event) => onDragStart(event, editable, "resize")}
            aria-label="缩放题目范围"
          />
        </div>
      ) : null}

      {editable && editableIsAsset ? (
        <div
          className={`asset-box role-${editable.role ?? "question"}`}
          style={boxStyle(editable.bbox)}
          onPointerDown={(event) => onDragStart(event, editable, "move")}
        >
          <span>
            <ImageIcon size={11} /> {roleLabel(editable.role ?? "question")} · Del 删除
          </span>
          <button
            type="button"
            className="resize-handle"
            onPointerDown={(event) => onDragStart(event, editable, "resize")}
            aria-label="缩放裁剪框"
          />
        </div>
      ) : null}

      {highlight?.kind === "box" ? (
        <span
          key={`pulse-${highlight.token}`}
          className="question-box-pulse"
          style={boxStyle(highlight.bbox)}
          aria-hidden="true"
          data-reveal-pulse
        />
      ) : null}
      {highlight?.kind === "point" ? (
        <span
          key={`point-${highlight.token}`}
          className="stage-point-marker"
          style={{ top: `${highlight.y}%` }}
          aria-hidden="true"
          data-reveal-point
        />
      ) : null}
    </>
  );
}
