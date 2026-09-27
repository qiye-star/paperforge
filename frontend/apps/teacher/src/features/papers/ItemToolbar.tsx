/**
 * 预览里点题后出现的浮动工具条（D4/R24，照 J-Builder 中栏选中题右上角那一条）：上移 / 下移 / 分值 / 移除。
 * `PaperSheet` 把它渲染在选中题块里、外面包了 `no-print`，并拦住点击冒泡（不会再触发「选中本题」）。
 */
import { ScoreInput } from "./ScoreInput";

export interface ItemToolbarProps {
  score: number;
  canMoveUp: boolean;
  canMoveDown: boolean;
  onMove: (delta: -1 | 1) => void;
  onScore: (score: number) => void;
  onRemove: () => void;
}

export function ItemToolbar({ score, canMoveUp, canMoveDown, onMove, onScore, onRemove }: ItemToolbarProps) {
  return (
    <div className="pb-item-toolbar" role="toolbar" aria-label="本题操作">
      <button type="button" className="btn pb-btn-xs" disabled={!canMoveUp} onClick={() => onMove(-1)}>
        上移
      </button>
      <button type="button" className="btn pb-btn-xs" disabled={!canMoveDown} onClick={() => onMove(1)}>
        下移
      </button>
      <label className="pb-toolbar-score">
        <ScoreInput value={score} onCommit={onScore} />
        <span>分</span>
      </label>
      <button type="button" className="btn pb-btn-xs pb-btn-quiet" onClick={onRemove}>
        移除
      </button>
    </div>
  );
}
