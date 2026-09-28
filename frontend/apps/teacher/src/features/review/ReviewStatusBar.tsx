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
 * 判定刻意只用 `stats`（而不是逐题重扫 `consistency`）：`visionSingleCount` 是服务端统计的
 * 「整卷只有视觉一路」的题数，与 `questionCount` 相等即整卷降级。注意它**不是**同一行右侧
 * 「仅视觉 N」用的那个指标——后者渲染的是 `stats.visionOnlyCount`（两路都跑了、文字层那路
 * 没给出值的题数，属于双路而非降级），两者同名易混但含义不同，不要互相代换。
 * `vision_only` 不算降级，模式仍是双路。
 *
 * 三条规格文案原样渲染（§2.4b）：`文档类型：含答案` / `解析模式：双路（文字层 + 视觉）`，
 * `questions_only` 追加「本文档无答案，答案与解析字段已豁免校验」，降级为 `vision_single`
 * 追加「未检测到可用文字层，已降级为纯视觉识别，全部题目需人工确认」。统计行严格按 mock 的
 * 格式拼：`68 题 · 自动入库 44 · 待审 24（冲突 6 · 仅视觉 15 · 仅文字 3）`。
 *
 * **批量采纳**：与差异面板 `DiffPanel` 是**同一个 `ADOPT_ALL`** 的第二个入口（顶部一键 +
 * 题内逐字段），本组件只调共享的 `confirmAdoptAll`（`./adoptAll.ts`）——二次确认文案与派发
 * 逻辑只此一份，不与 DiffPanel 各写一遍。
 * 真正的批量落库（`POST /questions/batch-update`）是保存编排（T18）的事——这里不发起任何网络请求。
 *
 * props-in / callbacks-out：数据（document/stats）与 `dispatch` 从 props 进；「更多」菜单里的
 * 四个入口（全部标记为已入库 / 答案导入 / 试卷详情 / 全部移出题库）都是 T18 的编排，本组件只给
 * 回调挂点。**「导入答案」不再以"已入库题目数 > 0"为前提**：那是旧实现的客户端门槛，规格没有
 * 这条要求，而答案导入的候选题本来就由服务端按节给出（没有入库题时对话框自己会呈现空态）。
 *
 * **09c §9.1（顶部并成一行）**：拆成两个导出，由 `ReviewPage` 放进 `review-topbar`——
 * `ReviewStatusMeta`（文档类型 / 解析模式 / 统计 / 追加说明，挂在标题下面那行小字里）与
 * `ReviewStatusActions`（「采纳全部…」菜单、缩放组、视图菜单、更多菜单）。两路批量采纳从并排两个按钮
 * 收进「采纳全部…」按钮打开的小菜单（`div.ui-pop[role=menu]`），`data-batch-adopt` 挂在菜单项上。
 *
 * **「视图」菜单**（10e §四.3，决策 36）：「显示连线」开关（题框与答案区之间的细线）。只是本机偏好——值与读写
 * `localStorage` 都在容器里（`reviewViewPrefs.ts`），本组件只画勾选框、回调新值；不传回调就不渲染这个菜单。
 */

import { useEffect, useRef, useState, type Dispatch } from "react";
import { CheckCheck, ChevronDown, Eye, FileUp, Info, MoreHorizontal, Trash2, ZoomIn, ZoomOut } from "lucide-react";
import { useConfirm } from "@jianti/ui";

import {
  ZOOM_MAX,
  ZOOM_MIN,
  ZOOM_STEP,
  type ReviewAction,
  type ReviewDocument,
  type ReviewStats,
} from "./reviewMachine";
import { confirmAdoptAll } from "./adoptAll";

export interface ReviewStatusMetaProps {
  document: ReviewDocument;
  stats: ReviewStats;
}

export interface ReviewStatusActionsProps {
  /** 当前缩放（55~120）——缩放归 view state。 */
  zoom: number;
  dispatch: Dispatch<ReviewAction>;
  /** 更多菜单：导入答案卷。 */
  onImportAnswers: () => void;
  /** 更多菜单：打开「试卷详情」编辑器。 */
  onOpenDocumentDetails: () => void;
  /** 更多菜单：把全部题目移出题库（保留识别内容）。 */
  onRemoveAllFromBank: () => void;
  /**
   * 更多菜单：把**当前加载的、尚未入库的**题目一次性标记为已入库
   * （一次 `POST /questions/batch-update`，逐题 `status:"approved"`）。
   */
  onApproveAll: () => void;
  /**
   * 更多菜单：删除这份试卷（`POST /documents/{id}/delete` 的两种模式）。
   *
   * **可选**，且不传就完全不渲染这两个入口——审核台容器（T18）在真实路由里传它，单元测试与
   * 旧调用点不传也不会看到一个点了会崩的按钮。
   */
  onDeleteDocument?: (mode: "with_questions" | "source_only") => void;
  /** 批量操作进行中——禁用相应入口。 */
  busy?: boolean;
  /** 尚未入库的题数——「全部标记为已入库」的文案与禁用态。 */
  unapprovedCount?: number;
  /** 视图菜单：「显示连线」的当前值。 */
  showConnectors?: boolean;
  /** 视图菜单：切换「显示连线」。不传就不渲染视图菜单。 */
  onToggleConnectors?: (next: boolean) => void;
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

export function ReviewStatusMeta({ document, stats }: ReviewStatusMetaProps) {
  const mode = parseMode(stats);
  const kindLabel = document.contentKind ? (KIND_LABELS[document.contentKind] ?? document.contentKind) : "未知";
  const isQuestionsOnly = document.contentKind === "questions_only";
  return (
    <span className="review-status-meta">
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
    </span>
  );
}

/**
 * 「采纳全部…」：一个按钮开小菜单，两项各走共享的 `confirmAdoptAll`。WAI-ARIA 菜单按钮：打开时焦点落到第一项，
 * ↑↓ / Home / End 在两项之间走，Esc 收起并把焦点还给按钮；点外面也收起。方向键在菜单里被吃掉，
 * 不会漏到审核台的切题快捷键（页面监听器另外按 role=menu 放行）。
 */
function BatchAdoptMenu({ dispatch, busy }: { dispatch: Dispatch<ReviewAction>; busy: boolean }) {
  const confirm = useConfirm();
  const [open, setOpen] = useState(false);
  const wrapRef = useRef<HTMLDivElement>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);

  const items = () => Array.from(menuRef.current?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]') ?? []);

  useEffect(() => {
    if (open) menuRef.current?.querySelector<HTMLButtonElement>('[role="menuitem"]')?.focus();
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const onPointer = (event: MouseEvent) => {
      if (!wrapRef.current?.contains(event.target as Node)) setOpen(false);
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.stopPropagation();
      setOpen(false);
      buttonRef.current?.focus();
    };
    document.addEventListener("mousedown", onPointer);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onPointer);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

  const pick = (source: "text" | "vision") => {
    setOpen(false);
    void confirmAdoptAll(dispatch, source, confirm);
  };

  return (
    <div
      className="review-batch-actions"
      ref={wrapRef}
      onBlur={(event) => {
        // Tab 走出菜单（焦点离开整个按钮 + 菜单）时收起。
        if (open && !wrapRef.current?.contains(event.relatedTarget as Node | null)) setOpen(false);
      }}
    >
      <button
        ref={buttonRef}
        type="button"
        className="btn btn-small"
        aria-haspopup="menu"
        aria-expanded={open}
        data-batch-adopt-menu
        disabled={busy}
        onClick={() => setOpen((value) => !value)}
      >
        采纳全部… <ChevronDown size={13} aria-hidden="true" />
      </button>
      {open ? (
        <div
          ref={menuRef}
          className="ui-pop review-batch-menu"
          role="menu"
          aria-label="采纳全部"
          onKeyDown={(event) => {
            const list = items();
            const index = list.indexOf(document.activeElement as HTMLButtonElement);
            let next: number | null = null;
            if (event.key === "ArrowDown") next = (index + 1) % list.length;
            else if (event.key === "ArrowUp") next = (index - 1 + list.length) % list.length;
            else if (event.key === "Home") next = 0;
            else if (event.key === "End") next = list.length - 1;
            if (next === null) return;
            event.preventDefault();
            event.stopPropagation();
            list[next]?.focus();
          }}
        >
          <button type="button" role="menuitem" tabIndex={-1} className="ui-menu-item" data-batch-adopt="text" disabled={busy} onClick={() => pick("text")}>
            采纳全部文字层
          </button>
          <button type="button" role="menuitem" tabIndex={-1} className="ui-menu-item" data-batch-adopt="vision" disabled={busy} onClick={() => pick("vision")}>
            采纳全部视觉
          </button>
        </div>
      ) : null}
    </div>
  );
}

export function ReviewStatusActions({
  zoom,
  dispatch,
  onImportAnswers,
  onOpenDocumentDetails,
  onRemoveAllFromBank,
  onApproveAll,
  onDeleteDocument,
  busy = false,
  unapprovedCount = 0,
  showConnectors = true,
  onToggleConnectors,
}: ReviewStatusActionsProps) {
  const zoomBy = (delta: number) => dispatch({ type: "SET_ZOOM", zoom: zoom + delta });

  return (
    <div className="review-status-actions header-actions">
      <BatchAdoptMenu dispatch={dispatch} busy={busy} />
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

      {onToggleConnectors ? (
        <details className="review-more-menu review-view-menu" data-view-menu>
          <summary className="btn btn-small">
            <Eye size={15} /> 视图
          </summary>
          <div>
            <label className="review-view-option">
              <input
                type="checkbox"
                data-view-connectors
                checked={showConnectors}
                onChange={(event) => onToggleConnectors(event.target.checked)}
              />
              <span>
                <strong>显示连线</strong>
                <small>题框与答案区之间的细线（只记在本机）</small>
              </span>
            </label>
          </div>
        </details>
      ) : null}

      <details className="review-more-menu">
        <summary className="btn btn-small">
          <MoreHorizontal size={15} /> 更多
        </summary>
        <div>
          <button
            type="button"
            data-more-approve-all
            disabled={busy || unapprovedCount === 0}
            title={unapprovedCount === 0 ? "全部题目都已在题库中" : "把当前尚未入库的题目一次入库"}
            onClick={(event) => {
              event.currentTarget.closest("details")?.removeAttribute("open");
              onApproveAll();
            }}
          >
            <CheckCheck size={14} />
            <span>
              <strong>全部标记为已入库</strong>
              <small>
                {unapprovedCount === 0
                  ? "没有待入库的题目"
                  : `把当前 ${unapprovedCount} 道尚未入库的题一次入库`}
              </small>
            </span>
          </button>
          <button
            type="button"
            disabled={busy}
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
          {/*
            删除文档的两个模式（旧实现「更多」菜单里的最后两项）。不传回调就整块不渲染——
            这是只加不改的扩展，旧调用点与单测不受影响。省略号用两段文案区分后果，因为
            `with_questions` 会连题库里的题一起删，认错一次就找不回来了。
          */}
          {onDeleteDocument ? (
            <>
              <button
                className="danger"
                type="button"
                data-more-delete-source
                disabled={busy}
                onClick={(event) => {
                  event.currentTarget.closest("details")?.removeAttribute("open");
                  onDeleteDocument("source_only");
                }}
              >
                <Trash2 size={14} />
                <span>
                  <strong>删除原卷，保留题目</strong>
                  <small>只删原始文件与页面图</small>
                </span>
              </button>
              <button
                className="danger"
                type="button"
                data-more-delete-all
                disabled={busy}
                onClick={(event) => {
                  event.currentTarget.closest("details")?.removeAttribute("open");
                  onDeleteDocument("with_questions");
                }}
              >
                <Trash2 size={14} />
                <span>
                  <strong>连题目一起删除</strong>
                  <small>不可恢复</small>
                </span>
              </button>
            </>
          ) : null}
        </div>
      </details>
    </div>
  );
}
