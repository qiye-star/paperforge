/**
 * 审核台顶部状态条 —— docs/plan/10 §3.1/§3.8、docs/rebuild/10 §2.4b、验收 15/16。
 *
 * 只负责「这一屏现在是什么模式、数字对不对、怎么缩放、怎么批量处置」——左侧的文档类型/解析模式
 * 与统计数字，右侧的缩放控件、批量采纳与「更多」菜单。文档标题、返回、审核进度条属于路由壳
 * （ReviewPage）的排版，不在这里。
 *
 * **解析模式怎么判定**（规格 §2.4b 的「解析模式」那一行）：
 *
 * - `stats.questionCount > 0 && stats.visionSingleCount === stats.questionCount` → **纯视觉**：
 *   整卷每一道题都只有视觉一路（`vision_single`），说明没检测到可用文字层、已降级。
 * - 否则 → **双路（文字层 + 视觉）**。
 *
 * 判定刻意只用 `stats`（而不是逐题重扫 `consistency`）：同一行右侧渲染的「仅视觉 N」也来自
 * `stats.visionSingleCount`，两处同源才能保证不会出现「数字说 68/68 纯视觉、模式却说双路」这种
 * 自相矛盾的显示。`vision_only`（两路都跑了、文字层那路没给出值）不算降级，模式仍是双路。
 *
 * 三条规格文案原样渲染（§2.4b）：`文档类型：含答案` / `解析模式：双路（文字层 + 视觉）`，
 * `questions_only` 追加「本文档无答案，答案与解析字段已豁免校验」，降级为 `vision_single`
 * 追加「未检测到可用文字层，已降级为纯视觉识别，全部题目需人工确认」。统计行严格按 mock 的
 * 格式拼：`68 题 · 自动入库 44 · 待审 24（冲突 6 · 仅视觉 15 · 仅文字 3）`。
 *
 * **批量采纳**：与差异面板 `DiffPanel` 是**同一个 `ADOPT_ALL`** 的第二个入口（顶部一键 +
 * 题内逐字段），本组件只派发那一条动作，绝不复制它的落定逻辑。二次确认的文案与 DiffPanel 一致。
 * 真正的批量落库（`POST /questions/batch-update`）是保存编排（T18）的事——这里不发起任何网络请求。
 *
 * props-in / callbacks-out：数据（document/stats）与 `dispatch` 从 props 进；「更多」菜单里的
 * 三个入口（答案导入 / 试卷详情 / 全部移出题库）都是 T18 的编排，本组件只给回调挂点。
 */

import type { Dispatch } from "react";
import { FileUp, Info, MoreHorizontal, Trash2, ZoomIn, ZoomOut } from "lucide-react";

import {
  ZOOM_MAX,
  ZOOM_MIN,
  ZOOM_STEP,
  type ReviewAction,
  type ReviewDocument,
  type ReviewStats,
} from "./reviewMachine";

export interface ReviewStatusBarProps {
  document: ReviewDocument;
  stats: ReviewStats;
  /** 当前缩放（55~120）——缩放归 view state。 */
  zoom: number;
  dispatch: Dispatch<ReviewAction>;
  /** 更多菜单：导入答案卷。 */
  onImportAnswers: () => void;
  /** 更多菜单：打开「试卷详情」编辑器。 */
  onOpenDocumentDetails: () => void;
  /** 更多菜单：把全部题目移出题库（保留识别内容）。 */
  onRemoveAllFromBank: () => void;
  /** 批量操作进行中——禁用相应入口。 */
  busy?: boolean;
  /** 「导入答案」开关：旧实现要求先有入库题目（无入库题时禁用）。 */
  canImportAnswers?: boolean;
}

/** 文档类型的展示文案；未知/为空时原样显示 `未知`，不吞掉新值。 */
const KIND_LABELS: Record<string, string> = {
  with_answers: "含答案",
  questions_only: "无答案",
  answers_only: "仅答案",
};

/** 解析模式：整卷只有视觉一路 → `vision_single`（降级纯视觉）；否则双路。 */
function parseMode(stats: ReviewStats): "dual" | "vision_single" {
  return stats.questionCount > 0 && stats.visionSingleCount === stats.questionCount
    ? "vision_single"
    : "dual";
}

export function ReviewStatusBar({
  document,
  stats,
  zoom,
  dispatch,
  onImportAnswers,
  onOpenDocumentDetails,
  onRemoveAllFromBank,
  busy = false,
  canImportAnswers = false,
}: ReviewStatusBarProps) {
  const mode = parseMode(stats);
  const kindLabel = document.contentKind ? (KIND_LABELS[document.contentKind] ?? document.contentKind) : "未知";
  const isQuestionsOnly = document.contentKind === "questions_only";

  const adoptAll = (source: "text" | "vision") => {
    const label = source === "text" ? "文字层" : "视觉";
    if (!window.confirm(`将本卷所有未处理的差异字段统一采纳「${label}」的取值？`)) return;
    // 只派发一条 ADOPT_ALL——与 DiffPanel 的两个按钮是同一条动作，落定逻辑在 reducer 里。
    // 批量落库交给 T18 的保存编排，这里不发任何请求。
    dispatch({ type: "ADOPT_ALL", source });
  };

  const zoomBy = (delta: number) => dispatch({ type: "SET_ZOOM", zoom: zoom + delta });

  return (
    <div className="review-status-bar">
      <div className="review-status-meta">
        <span className="status-doc-kind">文档类型：{kindLabel}</span>
        <span className="status-parse-mode">
          解析模式：{mode === "dual" ? "双路（文字层 + 视觉）" : "纯视觉"}
        </span>
        <span className="review-status-stats">
          {stats.questionCount} 题 · 自动入库 {stats.autoIngestCount} · 待审 {stats.pendingCount}
          （冲突 {stats.conflictCount} · 仅视觉 {stats.visionOnlyCount} · 仅文字 {stats.textOnlyCount}）
        </span>
        {isQuestionsOnly ? (
          <span className="status-note status-answer-exempt">
            本文档无答案，答案与解析字段已豁免校验
          </span>
        ) : null}
        {mode === "vision_single" ? (
          <span className="status-note status-vision-degraded">
            未检测到可用文字层，已降级为纯视觉识别，全部题目需人工确认
          </span>
        ) : null}
      </div>

      <div className="review-status-actions header-actions">
        <div className="review-batch-actions">
          <button type="button" data-batch-adopt="text" disabled={busy} onClick={() => adoptAll("text")}>
            采纳全部文字层
          </button>
          <button
            type="button"
            data-batch-adopt="vision"
            disabled={busy}
            onClick={() => adoptAll("vision")}
          >
            采纳全部视觉
          </button>
        </div>

        <div className="zoom-control" aria-label="原卷缩放">
          <button
            type="button"
            aria-label="缩小原卷"
            title="缩小原卷"
            disabled={zoom <= ZOOM_MIN}
            onClick={() => zoomBy(-ZOOM_STEP)}
          >
            <ZoomOut size={15} />
          </button>
          <span aria-live="polite">{zoom}%</span>
          <button
            type="button"
            aria-label="放大原卷"
            title="放大原卷"
            disabled={zoom >= ZOOM_MAX}
            onClick={() => zoomBy(ZOOM_STEP)}
          >
            <ZoomIn size={15} />
          </button>
        </div>

        <details className="review-more-menu">
          <summary className="btn btn-small">
            <MoreHorizontal size={15} /> 更多
          </summary>
          <div>
            <button
              type="button"
              disabled={busy || !canImportAnswers}
              title={canImportAnswers ? "" : "请先审核入库题目"}
              onClick={(event) => {
                event.currentTarget.closest("details")?.removeAttribute("open");
                onImportAnswers();
              }}
            >
              <FileUp size={14} />
              <span>
                <strong>导入答案</strong>
                <small>从答案 PDF 或图片匹配已入库题目</small>
              </span>
            </button>
            <button
              type="button"
              onClick={(event) => {
                event.currentTarget.closest("details")?.removeAttribute("open");
                onOpenDocumentDetails();
              }}
            >
              <Info size={14} />
              <span>
                <strong>试卷详情</strong>
                <small>修改学科、年级、年份和来源信息</small>
              </span>
            </button>
            <button
              className="danger"
              type="button"
              data-more-remove-all
              disabled={busy}
              onClick={(event) => {
                event.currentTarget.closest("details")?.removeAttribute("open");
                onRemoveAllFromBank();
              }}
            >
              <Trash2 size={14} />
              <span>
                <strong>全部移出题库</strong>
                <small>保留识别内容，可稍后重新入库</small>
              </span>
            </button>
          </div>
        </details>
      </div>
    </div>
  );
}
