/**
 * 漏题检查条 —— docs/rebuild/10d §二.4、验收「故意让一道题的锚点失效，`swallowed_question` 能报出来并定位」。
 *
 * 状态条下方一行：节内缺号（`sectionGaps`，即服务端 `sectionWarnings`）+ 四类 `diagnostics` 的计数，
 * 为零的项不显示；全部为零时只写一句「未发现问题」、不可展开。点开是清单，点一条就定位：
 *
 * | 条目 | 定位 |
 * |---|---|
 * | 缺号 | 本节「最近一题」（`nearestQuestionForGap`：题号小于缺号的最大者优先）→ 选中并定位；本节没题 → 跳到本节起始页 |
 * | 诊断带 `questionId`（且这道题还在） | 选中该题并定位到它的首段框 |
 * | 诊断不带 `questionId` | 跳到 `pageNumber` 的第 `y`% 行（`y` 为 null → 页首） |
 *
 * **只按 `kind` 分支**（前端 CLAUDE.md：业务代码不匹配文案）。每条的展示文案由这里用 kind + 字段拼，
 * `text` 只作为「证据行」原样引出来给教师对照原卷，不参与任何判断。
 *
 * **10e：「待绑定图片 N」**（`pending_image`，排在最后）。服务端每张 `pending` 的图给一条诊断（带 `looseImageId`），
 * 但计数以**本地**的待绑定图片状态为准：绑定 / 忽略的回执一到，这张图立刻从清单里消失（诊断要等下一次重取才更新）；
 * 撤销后回到 `pending` 的图即使诊断里还没有，也补进清单。点一条＝定位到那张图并打开它的绑定面板
 * （`onRevealLooseImage`）；本地找不到那张图时退回按位置定位。
 *
 * **10f §六：「入库后合并 N 题」**（排在最后）。有 `mergeTarget` 的题数 > 0 时加**一条提示**（不是问题，**不参与入库门槛**
 * ——入库照常进行，合并发生在入库那一刻）：计数行写「入库后合并 N 题」，清单里一条，点它定位到卷面顺序的第一道。
 * 只有这一条时照样可以展开，但计数行先写「未发现问题」，配色也不按问题的橙色（`info-only`）。
 *
 * props-in / callbacks-out：吃数据侧的 `state`（很少变），定位回调由容器注入（`revealQuestion` /
 * `revealPoint` / `revealLooseImage`，都是稳定引用）。展开与否、最近点过哪一条是纯局部 UI 状态。
 */

import { useState } from "react";
import { ChevronDown, ChevronRight, SearchCheck } from "lucide-react";

import {
  mergeTargetQuestions,
  nearestQuestionForGap,
  pendingLooseImages,
  type ReviewDiagnostic,
  type ReviewDiagnosticKind,
  type ReviewState,
} from "./reviewMachine";

export interface MissingCheckBarProps {
  state: ReviewState;
  /** 选中并定位一道题（容器的 `revealQuestion`）。 */
  onRevealQuestion: (questionId: string) => void;
  /** 定位到某页某高度（`y` 为 null → 页首）。 */
  onRevealPoint: (pageNumber: number, y: number | null) => void;
  /** 定位到一张待绑定图片并打开它的绑定面板（容器的 `revealLooseImage`）。不传时退回按位置定位。 */
  onRevealLooseImage?: (looseImageId: string) => void;
}

/** 计数条与清单里的类别名（10d §二.4 的口径）。 */
const KIND_LABELS: Record<ReviewDiagnosticKind, string> = {
  swallowed_question: "疑似吞题",
  unrecognized_anchor: "疑似漏识别",
  vision_extra: "视觉补报",
  page_without_boxes: "无框页",
  pending_image: "待绑定图片",
};

/** 计数条里各类的先后（缺号总在最前；待绑定图片排最后，它不是漏题，是入库前要做的决定）。 */
const KIND_ORDER: readonly ReviewDiagnosticKind[] = [
  "swallowed_question",
  "unrecognized_anchor",
  "vision_extra",
  "page_without_boxes",
  "pending_image",
];

type CheckItem =
  | {
      kind: "gap";
      key: string;
      sectionId: string | null;
      sectionLabel: string;
      number: number;
    }
  | {
      kind: "pending_image";
      key: string;
      /** 本地认得的那张图；诊断里的 id 本地找不到时为 `null`（退回按位置定位）。 */
      looseImageId: string | null;
      pageNumber: number;
      y: number | null;
      text: string;
    }
  | { kind: Exclude<ReviewDiagnosticKind, "pending_image">; key: string; diagnostic: ReviewDiagnostic };

/** 10f：「入库后合并 N 题」这一条提示（不是问题，不计入问题项）。 */
interface MergeCheckItem {
  kind: "merge";
  key: string;
  /** 卷面顺序；点这一条定位到第一道。 */
  questionIds: string[];
  numbers: string[];
}

function kindLabel(kind: CheckItem["kind"] | MergeCheckItem["kind"]): string {
  if (kind === "gap") return "缺号";
  if (kind === "merge") return "提示";
  return KIND_LABELS[kind] ?? kind;
}

/** 清单里最多点名几道题号，多了写「等 N 题」。 */
const MERGE_NUMBERS_SHOWN = 8;

function mergeItemOf(state: ReviewState): MergeCheckItem | null {
  const questions = mergeTargetQuestions(state);
  if (questions.length === 0) return null;
  return {
    kind: "merge",
    key: "merge",
    questionIds: questions.map((question) => question.id),
    numbers: questions.map((question) => question.number.trim()),
  };
}

function mergeItemNote(item: MergeCheckItem): string {
  const shown = item.numbers.slice(0, MERGE_NUMBERS_SHOWN).join("、");
  const which =
    item.numbers.length > MERGE_NUMBERS_SHOWN ? `第 ${shown} 等 ${item.numbers.length} 题` : `第 ${shown} 题`;
  return `${which}与题库里已有的同一道题相同，入库后合并显示；不影响入库`;
}

/** 清单条目：缺号按节、按缺号逐个展开；诊断按 `KIND_ORDER` 分类、类内保持服务端顺序。 */
function buildItems(state: ReviewState): CheckItem[] {
  const items: CheckItem[] = [];
  state.sectionGaps.forEach((gap, gapIndex) => {
    const sectionLabel = gap.sectionId ? (state.sections[gap.sectionId]?.label ?? "未知分节") : "未分节";
    for (const number of gap.missingNumbers) {
      items.push({
        kind: "gap",
        key: `gap:${gap.sectionId ?? gapIndex}:${number}`,
        sectionId: gap.sectionId,
        sectionLabel,
        number,
      });
    }
  });
  for (const kind of KIND_ORDER) {
    if (kind === "pending_image") continue;
    state.diagnostics.forEach((diagnostic, index) => {
      if (diagnostic.kind !== kind) return;
      items.push({ kind, key: `${kind}:${index}`, diagnostic });
    });
  }
  items.push(...pendingImageItems(state));
  return items;
}

/**
 * 「待绑定图片」清单：服务端诊断 ∪ 本地 `pending` 的图，按本地状态过滤（见文件头）。一张图一条。
 */
function pendingImageItems(state: ReviewState): CheckItem[] {
  const items: CheckItem[] = [];
  const seen = new Set<string>();
  state.diagnostics.forEach((diagnostic, index) => {
    if (diagnostic.kind !== "pending_image") return;
    const id = diagnostic.looseImageId ?? null;
    const local = id ? state.looseImages[id] : undefined;
    // 本地已经绑定 / 忽略了（回执比诊断新）→ 不再算它。
    if (local && local.status !== "pending") return;
    if (id) {
      if (seen.has(id)) return;
      seen.add(id);
    }
    items.push({
      kind: "pending_image",
      key: `pending_image:${id ?? index}`,
      looseImageId: local ? local.id : null,
      pageNumber: local?.pageNumber ?? diagnostic.pageNumber,
      y: local?.bbox.y ?? diagnostic.y,
      text: diagnostic.text,
    });
  });
  for (const image of pendingLooseImages(state)) {
    if (seen.has(image.id)) continue;
    items.push({
      kind: "pending_image",
      key: `pending_image:${image.id}`,
      looseImageId: image.id,
      pageNumber: image.pageNumber,
      y: image.bbox.y,
      text: "",
    });
  }
  return items.sort((a, b) =>
    a.kind === "pending_image" && b.kind === "pending_image"
      ? a.pageNumber - b.pageNumber || (a.y ?? 0) - (b.y ?? 0)
      : 0,
  );
}

/** 一条诊断的标题——kind + 字段拼出来的人话（不解析 `text`）。 */
function diagnosticTitle(diagnostic: ReviewDiagnostic): string {
  const section = diagnostic.sectionLabel ? `${diagnostic.sectionLabel} · ` : "";
  const number = diagnostic.number ? `第 ${diagnostic.number} 题` : "有一题";
  switch (diagnostic.kind) {
    case "swallowed_question":
      return `${section}${number}疑似吞进了下一题（同一题里出现了两处答案）`;
    case "unrecognized_anchor":
      return diagnostic.number
        ? `${section}以「${diagnostic.number}.」开头的一行没有被识别成题目`
        : `${section}有一行形似题号的文字没有被识别成题目`;
    case "vision_extra":
      return `${section}${number}只有视觉识别报出，文字层里没有，请对照原卷确认`;
    case "page_without_boxes":
      return "这一页没有任何题框（封面、说明页可忽略）";
    default:
      return kindLabel(diagnostic.kind);
  }
}

export function MissingCheckBar({
  state,
  onRevealQuestion,
  onRevealPoint,
  onRevealLooseImage,
}: MissingCheckBarProps) {
  const [open, setOpen] = useState(false);
  const [activeKey, setActiveKey] = useState<string | null>(null);

  const items = buildItems(state);
  const mergeItem = mergeItemOf(state);
  const counts = new Map<CheckItem["kind"], number>();
  for (const item of items) counts.set(item.kind, (counts.get(item.kind) ?? 0) + 1);
  const summary = (["gap", ...KIND_ORDER] as const)
    .filter((kind) => (counts.get(kind) ?? 0) > 0)
    .map((kind) => ({ kind, label: kindLabel(kind), count: counts.get(kind) ?? 0 }));

  if (items.length === 0 && !mergeItem) {
    return (
      <div className="missing-check-bar calm no-print" data-missing-check="clear" role="status">
        <SearchCheck size={13} />
        <span>漏题检查：未发现问题</span>
      </div>
    );
  }

  // 只有「入库后合并」这条提示、没有任何问题：照样可以展开，但不按问题的样子呈现。
  const infoOnly = items.length === 0;

  const locateMerge = (item: MergeCheckItem) => {
    setActiveKey(item.key);
    const first = item.questionIds.find((id) => state.questions[id]);
    if (first) onRevealQuestion(first);
  };

  const locate = (item: CheckItem) => {
    setActiveKey(item.key);
    if (item.kind === "gap") {
      const questionId = nearestQuestionForGap(state, item.sectionId, item.number);
      if (questionId) {
        onRevealQuestion(questionId);
        return;
      }
      const section = item.sectionId ? state.sections[item.sectionId] : undefined;
      const firstPage = state.pageOrder.map((id) => state.pages[id]?.pageNumber).find((page) => page !== undefined);
      onRevealPoint(section?.pageFrom ?? firstPage ?? 1, null);
      return;
    }
    if (item.kind === "pending_image") {
      if (item.looseImageId && onRevealLooseImage) {
        onRevealLooseImage(item.looseImageId);
        return;
      }
      onRevealPoint(item.pageNumber, item.y);
      return;
    }
    const { questionId, pageNumber, y } = item.diagnostic;
    // 诊断可能指向一道已经被删/被合并的题（服务端的快照晚于本地）——那就退回按位置定位。
    if (questionId && state.questions[questionId]) {
      onRevealQuestion(questionId);
      return;
    }
    onRevealPoint(pageNumber, y);
  };

  return (
    <div
      className={`missing-check-bar no-print${open ? " open" : ""}${infoOnly ? " info-only" : ""}`}
      data-missing-check={infoOnly ? "info" : "issues"}
    >
      <button
        type="button"
        className="missing-check-toggle"
        aria-expanded={open}
        data-missing-check-toggle
        onClick={() => setOpen((value) => !value)}
      >
        {open ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
        <span className="missing-check-title">漏题检查：</span>
        {infoOnly ? <span className="missing-check-count">未发现问题</span> : null}
        {summary.map((entry, index) => (
          <span className="missing-check-count" key={entry.kind} data-check-kind={entry.kind}>
            {index > 0 ? <i aria-hidden="true"> · </i> : null}
            {entry.label} <b>{entry.count}</b>
          </span>
        ))}
        {mergeItem ? (
          <span className="missing-check-count" data-check-kind="merge">
            <i aria-hidden="true"> · </i>
            入库后合并 <b>{mergeItem.numbers.length}</b> 题
          </span>
        ) : null}
      </button>

      {open ? (
        <ul className="missing-check-list" data-missing-check-list>
          {items.map((item) => {
            const pageNumber =
              item.kind === "gap" ? null : item.kind === "pending_image" ? item.pageNumber : item.diagnostic.pageNumber;
            const evidence =
              item.kind === "gap" ? "" : item.kind === "pending_image" ? item.text.trim() : item.diagnostic.text.trim();
            return (
              <li key={item.key}>
                <button
                  type="button"
                  className={`missing-check-item kind-${item.kind}${activeKey === item.key ? " active" : ""}`}
                  data-check-item={item.kind}
                  onClick={() => locate(item)}
                >
                  <span className="missing-check-kind">{kindLabel(item.kind)}</span>
                  <span className="missing-check-main">
                    <strong>
                      {item.kind === "gap"
                        ? `${item.sectionLabel} · 缺第 ${item.number} 题（题号在这里断开）`
                        : item.kind === "pending_image"
                          ? "一张图的位置不确定：请选择它属于哪道题，或忽略"
                          : diagnosticTitle(item.diagnostic)}
                    </strong>
                    {evidence ? <q className="missing-check-evidence">{evidence}</q> : null}
                  </span>
                  {pageNumber !== null ? <small>第 {pageNumber} 页</small> : null}
                </button>
              </li>
            );
          })}
          {mergeItem ? (
            <li key={mergeItem.key}>
              <button
                type="button"
                className={`missing-check-item kind-merge${activeKey === mergeItem.key ? " active" : ""}`}
                data-check-item="merge"
                onClick={() => locateMerge(mergeItem)}
              >
                <span className="missing-check-kind">{kindLabel(mergeItem.kind)}</span>
                <span className="missing-check-main">
                  <strong>入库后合并 {mergeItem.numbers.length} 题</strong>
                  <span className="missing-check-note">{mergeItemNote(mergeItem)}</span>
                </span>
              </button>
            </li>
          ) : null}
        </ul>
      ) : null}
    </div>
  );
}
