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
 */

import type { PointerEvent as ReactPointerEvent } from "react";
import { Crop, ImageIcon } from "lucide-react";

import type { BBox, ReviewAssetRole } from "./reviewMachine";
import type { DragMode, DragTarget } from "./useDragBox";

/** 同页一道题的静态框。`regionCount` 只用来拼"跨 N 页"标签。 */
export interface StaticQuestionBox {
  questionId: string;
  number: string;
  bbox: BBox;
  regionCount: number;
}

/** 同页一张图片资产的静态框。 */
export interface StaticAssetBox {
  assetId: string;
  questionId: string;
  role: ReviewAssetRole;
  bbox: BBox;
  /** 同页资产里的 1 基序号，仅用于标签文字。 */
  index: number;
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

export function BoxOverlay({
  pageNumber,
  questionBoxes,
  assetBoxes,
  editable,
  selectedQuestionId,
  onSelectQuestion,
  onSelectAsset,
  onDragStart,
}: BoxOverlayProps) {
  const editableIsAsset = editable?.kind === "asset";

  return (
    <>
      {questionBoxes.map((box) => (
        <button
          type="button"
          key={box.questionId}
          className={`question-box${box.questionId === selectedQuestionId ? " active" : ""}`}
          style={boxStyle(box.bbox)}
          onClick={(event) => {
            event.stopPropagation();
            onSelectQuestion(box.questionId, pageNumber);
          }}
          aria-label={`第 ${box.number} 题范围`}
        >
          <span>
            Q{box.number}
            {box.regionCount > 1 ? ` · 跨${box.regionCount}页` : ""}
          </span>
        </button>
      ))}

      {assetBoxes.map((asset) => (
        <button
          type="button"
          key={asset.assetId}
          className={`asset-box asset-box-passive role-${asset.role}`}
          style={boxStyle(asset.bbox)}
          onClick={(event) => {
            event.stopPropagation();
            onSelectAsset(asset.questionId, asset.assetId, pageNumber);
          }}
          aria-label={`编辑${roleLabel(asset.role)} ${asset.index}`}
        >
          <span>
            <ImageIcon size={11} /> {roleLabel(asset.role)} {asset.index}
          </span>
        </button>
      ))}

      {editable && !editableIsAsset ? (
        <div
          className="region-edit-box"
          style={boxStyle(editable.bbox)}
          onPointerDown={(event) => onDragStart(event, editable, "move")}
        >
          <span>
            <Crop size={11} /> 拖动题框 · Del 删除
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
    </>
  );
}
