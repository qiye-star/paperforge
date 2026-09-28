/**
 * 左侧题目列表 —— docs/plan/10 §3.1、docs/rebuild/10 §2.4b/§2.4c。
 *
 * 按**分节分组**（顺序即 `sectionOrder`，空节也保留——教师可能正要把题移进去），
 * 节内按**一致性等级排序**（`conflict` 最前、`both_agree` 最后），且 `both_agree`
 * 的题目**默认折叠**进一个 `<details>`（规格 §2.4b：`conflict` 最前，`both_agree` 最后
 * 并默认折叠）——非 `both_agree` 的题目照旧展开。
 *
 * 两条排序/分组逻辑全部走 T14 的选择器（`questionsBySection` / `sortQuestionsByConsistency`），
 * 本组件不自己重排——排序规则只有一处，改的时候不会两边漂移。
 *
 * props-in / callbacks-out：吃 `state` + `dispatch`，不建 Context（T18 负责接线）。
 *
 * ## 10d §二 的增量
 *
 * - **筛选**：全部 / 待审 / 冲突 / 有诊断（口径见 `QuestionListFilter`）。筛选值在 reducer 里
 *   （`SET_LIST_FILTER`），因为容器的键盘切题要在**同一份**筛选后的顺序里走；分组与排序统一走
 *   `questionListGroups`，键盘用的 `questionListOrder` 是它拍平的结果——两边不可能对不上。
 * - **点题 → 定位**：`onSelectQuestion`（容器传 `revealQuestion`：选中 + 舞台滚到题框 + 高亮）。
 * - **反向同步**：选中项无论从哪来（舞台上点框、键盘、漏题检查条、就绪提示条），列表都把它
 *   `scrollIntoView({block:"nearest"})`；切进「已一致」折叠组时先把组展开（`Disclosure.revealKey`）。
 *
 * ## 10e §八.2.1
 *
 * 列表最上方多一段「题图绑定」（`LooseImageRail`，行数据来自 `looseImageRailItems`）：本卷全部待绑定图片，点一条＝
 * `onSelectLooseImage`（容器传 `revealLooseImage`）。绑定面板开着时题目项不再高亮（右栏显示的是面板，不是那道题）。
 *
 * ## 10f §六
 *
 * 题目项右侧一枚合并小标记（`MergeBadge`）：入库后会合并的「合并」、已在题库合并组里的「已合并」。
 */

import { useEffect, useRef, type Dispatch } from "react";
import { Check } from "lucide-react";
import { typeLabels } from "@jianti/domain";
import { m } from "motion/react";
import { QuestionNumber, SegmentedControl, spring } from "@jianti/ui";

import { Disclosure } from "./Disclosure";
import { LooseImageRail } from "./LooseImageRail";
import { SectionHeader } from "./SectionHeader";
import {
  diagnosedQuestionIds,
  looseImageRailItems,
  materialExcerpt,
  questionListGroups,
  questionListOrder,
  type QuestionListFilter,
  type QuestionListMaterialGroup,
  type ReviewAction,
  type ReviewQuestion,
  type ReviewState,
} from "./reviewMachine";

export interface QuestionListProps {
  state: ReviewState;
  dispatch: Dispatch<ReviewAction>;
  /**
   * 点题的出口。容器传 `revealQuestion`（选中 + 舞台定位到题框并高亮）；不传时退回只派发
   * `SELECT_QUESTION`（组件单测与旧调用点）。
   */
  onSelectQuestion?: (questionId: string) => void;
  /**
   * 点节标题上的「学科待确认」→ 确认该节当前学科（容器立即 PATCH，服务端清掉标记，10d §四）。
   * 不传时徽标只作提示、不可点。
   */
  onConfirmSectionSubject?: (sectionId: string) => void;
  /**
   * 点共用材料的分组头（10d §三）。容器传 `revealMaterial`（选中材料 + 舞台定位到材料首段框并高亮，
   * 右栏换成材料面板）；不传时退回只派发 `SELECT_MATERIAL`。
   */
  onSelectMaterial?: (materialId: string) => void;
  /**
   * 点「题图绑定」里的一张图（10e §八.2.1）。容器传 `revealLooseImage`（舞台定位到图 + 打开绑定面板）；不传时退回只派发
   * `SELECT_LOOSE_IMAGE`。
   */
  onSelectLooseImage?: (looseImageId: string) => void;
}

/** 一致性等级的中文短标签（docs/rebuild/10 §2.4b 的状态条口径）。 */
const CONSISTENCY_LABELS: Record<string, string> = {
  conflict: "冲突",
  vision_only: "仅视觉",
  text_only: "仅文字",
  vision_single: "纯视觉",
  both_agree: "双路一致",
};

/** 筛选条的顺序与文案（10d §二.5）。 */
const FILTERS: ReadonlyArray<{ value: QuestionListFilter; label: string }> = [
  { value: "all", label: "全部" },
  { value: "pending", label: "待审" },
  { value: "conflict", label: "冲突" },
  { value: "diagnosed", label: "有诊断" },
];

/**
 * 10f §六：列表项右侧的合并小标记——还没入库、入库后会并进题库里已有那道题的写「合并」；已在题库合并组里的写
 * 「已合并」。两者互斥（在组里的题没有 `mergeTarget`）；标过「不是同一道题」的不标。
 */
function MergeBadge({ question }: { question: ReviewQuestion }) {
  if (question.merge) {
    return (
      <em className="question-list-merge merged" data-merge-badge="merged" title="已在题库合并显示">
        已合并
      </em>
    );
  }
  if (question.mergeTarget) {
    return (
      <em className="question-list-merge" data-merge-badge="target" title="题库里已有同一道题，入库后合并显示">
        合并
      </em>
    );
  }
  return null;
}

/** 已通过的题标一个中性的「已通过」；没通过的靠题号上的红圈表示（docs/rebuild/09b §5.2，决策 46）。 */
function ApprovedMark({ question }: { question: ReviewQuestion }) {
  if (question.status !== "approved") return null;
  return <span className="question-list-state">已通过</span>;
}

export function QuestionList({
  state,
  dispatch,
  onSelectQuestion,
  onConfirmSectionSubject,
  onSelectMaterial,
  onSelectLooseImage,
}: QuestionListProps) {
  const railRef = useRef<HTMLElement>(null);
  const groups = questionListGroups(state);
  const diagnosed = diagnosedQuestionIds(state);
  const filterLabel = FILTERS.find((item) => item.value === state.listFilter)?.label ?? "";
  // 选中的是材料 / 打开了绑定面板时，题目项不再高亮（右栏显示的是材料面板 / 绑定面板，不是那道题）。
  const activeQuestionId =
    state.selectedMaterialId || state.selectedLooseImageId ? null : state.selectedQuestionId;
  const activeMaterialId = state.selectedMaterialId;

  // 反向同步：选中项变了就把它滚进列表可见区（舞台上点框 / 键盘切题 / 漏题检查条都会走到这里）。
  // 已经可见时 `block: "nearest"` 是空操作，所以列表里自己点题不会引起跳动。
  useEffect(() => {
    const [attribute, id] = activeMaterialId
      ? (["materialHead", activeMaterialId] as const)
      : (["questionId", activeQuestionId] as const);
    if (!id) return;
    const selector = attribute === "materialHead" ? "[data-material-head]" : "[data-question-id]";
    const item = Array.from(railRef.current?.querySelectorAll<HTMLElement>(selector) ?? []).find(
      (element) => element.dataset[attribute] === id,
    );
    if (item && typeof item.scrollIntoView === "function") {
      item.scrollIntoView({ block: "nearest" });
    }
  }, [activeQuestionId, activeMaterialId]);

  const select = (questionId: string) => {
    if (onSelectQuestion) onSelectQuestion(questionId);
    else dispatch({ type: "SELECT_QUESTION", questionId });
  };

  const selectMaterial = (materialId: string) => {
    if (onSelectMaterial) onSelectMaterial(materialId);
    else dispatch({ type: "SELECT_MATERIAL", materialId });
  };

  const selectLooseImage = (looseImageId: string) => {
    if (onSelectLooseImage) onSelectLooseImage(looseImageId);
    else dispatch({ type: "SELECT_LOOSE_IMAGE", looseImageId });
  };

  /**
   * 共用材料的分组头 + 缩进的成员题（10d §三）。头上是「共用材料」标记、正文一行摘要与成员数（未筛选前
   * 的总数）；成员按 `material_order` 排，不参与一致性排序、也不进「已一致」折叠组。
   */
  const renderMaterial = ({ material, members }: QuestionListMaterialGroup) => (
    <div
      className={`question-list-material${material.id === activeMaterialId ? " active" : ""}`}
      key={material.id}
      data-material-id={material.id}
    >
      <button
        type="button"
        className="question-list-material-head"
        data-material-head={material.id}
        aria-current={material.id === activeMaterialId ? "true" : undefined}
        title={material.content || undefined}
        onClick={() => selectMaterial(material.id)}
      >
        <span className="question-list-material-tag">共用材料</span>
        <span className="question-list-material-excerpt">{materialExcerpt(material.content)}</span>
        <small>{material.questionIds.length} 题</small>
      </button>
      <div className="question-list-material-members">{members.map(renderItem)}</div>
    </div>
  );

  const renderItem = (question: ReviewQuestion) => (
    <button
      type="button"
      key={question.id}
      className={`question-list-item${question.id === activeQuestionId ? " active" : ""}`}
      data-question-id={question.id}
      data-diagnosed={diagnosed.has(question.id) ? "" : undefined}
      onClick={() => select(question.id)}
    >
      {/* 09c §9.1：选中项的底色块用 layoutId 从上一项滑过来（不错峰）。 */}
      {question.id === activeQuestionId ? (
        <m.span className="question-list-ind" layoutId="question-list-ind" transition={spring.snappy} aria-hidden="true" />
      ) : null}
      <QuestionNumber
        value={question.number}
        tone={question.status === "approved" ? "neutral" : "attention"}
        selected={question.id === activeQuestionId}
        className="question-number"
      />
      <span className="question-list-main">
        <strong>
          {typeLabels[question.type]}
          <MergeBadge question={question} />
        </strong>
        <small>
          {diagnosed.has(question.id) ? (
            <i className="question-list-diag" title="漏题检查对这道题有提示" aria-label="有诊断" />
          ) : null}
          {question.consistency
            ? CONSISTENCY_LABELS[question.consistency] ?? question.consistency
            : "无一致性信息"}
        </small>
      </span>
      <ApprovedMark question={question} />
    </button>
  );

  return (
    <aside className="question-rail no-print" ref={railRef}>
      <LooseImageRail
        items={looseImageRailItems(state)}
        selectedLooseImageId={state.selectedLooseImageId}
        onSelect={selectLooseImage}
      />

      <div className="rail-title">
        <span>本卷题目</span>
        <b>{state.questionOrder.length}</b>
      </div>

      {/* 09c §9.1：筛选换成 SegmentedControl（计数滚动、指示块滑过去）；`data-list-filter` 挂在各项按钮上。 */}
      <SegmentedControl
        id="question-filter"
        size="sm"
        ariaLabel="题目筛选"
        className="question-list-filters"
        value={state.listFilter}
        onChange={(filter) => dispatch({ type: "SET_LIST_FILTER", filter })}
        options={FILTERS.map((item) => ({
          value: item.value,
          label: item.label,
          count: questionListOrder(state, item.value).length,
          tone: item.value === "conflict" ? ("attention" as const) : undefined,
          data: { "data-list-filter": item.value },
        }))}
      />

      {groups.length === 0 ? (
        state.listFilter === "all" || state.questionOrder.length === 0 ? (
          <p className="hint">本卷未提取到题目</p>
        ) : (
          <p className="hint question-list-filter-empty">没有「{filterLabel}」的题目</p>
        )
      ) : null}

      {groups.map(({ section, materials, expanded, agreed, total }) => {
        // `both_agree` 的题目默认折叠——它们已经两路一致，最不需要教师盯；非 both_agree 的照旧展开。
        // 分区与排序都在 `questionListGroups` 里（键盘切题用的是同一个结果）。
        const agreedHasSelected = agreed.some((question) => question.id === activeQuestionId);
        return (
          <section className="question-list-group" key={section.id} data-section-id={section.id}>
            <SectionHeader
              section={section}
              questionCount={total}
              onRename={(label) =>
                dispatch({ type: "RENAME_SECTION", sectionId: section.id, label })
              }
              onChangeSubject={(subject) =>
                dispatch({ type: "SET_SECTION_SUBJECT", sectionId: section.id, subject })
              }
              onToggleQuestionSection={(isQuestionSection) =>
                dispatch({
                  type: "TOGGLE_SECTION_QUESTION_FLAG",
                  sectionId: section.id,
                  isQuestionSection,
                })
              }
              onConfirmSubject={
                onConfirmSectionSubject ? () => onConfirmSectionSubject(section.id) : undefined
              }
            />

            {materials.map(renderMaterial)}

            {expanded.map(renderItem)}

            {agreed.length > 0 ? (
              <Disclosure
                className="question-list-agreed"
                revealKey={agreedHasSelected ? state.selectedQuestionId : null}
                summary={
                  <>
                    <Check size={12} /> 已一致（{agreed.length}）
                  </>
                }
              >
                <div className="question-list-agreed-list">{agreed.map(renderItem)}</div>
              </Disclosure>
            ) : null}

            {total === 0 ? <p className="hint question-list-empty">本节暂无题目</p> : null}
          </section>
        );
      })}
    </aside>
  );
}
