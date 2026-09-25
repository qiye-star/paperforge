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
 */

import type { Dispatch } from "react";
import { AlertTriangle, Check } from "lucide-react";
import { typeLabels } from "@jianti/domain";

import { SectionHeader } from "./SectionHeader";
import {
  questionsBySection,
  sortQuestionsByConsistency,
  type ReviewAction,
  type ReviewQuestion,
  type ReviewState,
} from "./reviewMachine";

export interface QuestionListProps {
  state: ReviewState;
  dispatch: Dispatch<ReviewAction>;
}

/** 一致性等级的中文短标签（docs/rebuild/10 §2.4b 的状态条口径）。 */
const CONSISTENCY_LABELS: Record<string, string> = {
  conflict: "冲突",
  vision_only: "仅视觉",
  text_only: "仅文字",
  vision_single: "纯视觉",
  both_agree: "双路一致",
};

function ConsistencyIcon({ question }: { question: ReviewQuestion }) {
  if (question.status === "approved") return <Check size={14} className="status-ok" />;
  if (question.status === "needs_attention")
    return <AlertTriangle size={14} className="status-warn" />;
  return <i className="status-dot" />;
}

export function QuestionList({ state, dispatch }: QuestionListProps) {
  const groups = questionsBySection(state);

  const renderItem = (question: ReviewQuestion) => (
    <button
      type="button"
      key={question.id}
      className={`question-list-item${question.id === state.selectedQuestionId ? " active" : ""}`}
      onClick={() => dispatch({ type: "SELECT_QUESTION", questionId: question.id })}
    >
      <span className="question-number">{question.number}</span>
      <span className="question-list-main">
        <strong>{typeLabels[question.type]}</strong>
        <small>
          {question.consistency
            ? CONSISTENCY_LABELS[question.consistency] ?? question.consistency
            : "无一致性信息"}
        </small>
      </span>
      <ConsistencyIcon question={question} />
    </button>
  );

  return (
    <aside className="question-rail no-print">
      <div className="rail-title">
        <span>本卷题目</span>
        <b>{state.questionOrder.length}</b>
      </div>

      {groups.length === 0 ? <p className="hint">本卷未提取到题目</p> : null}

      {groups.map(({ section, questions }) => {
        const ordered = sortQuestionsByConsistency(questions);
        // `both_agree` 的题目默认折叠——它们已经两路一致，最不需要教师盯；非 both_agree
        // 的照旧展开。排序仍是 sortQuestionsByConsistency 的结果，这里只做分区。
        const agreed = ordered.filter((question) => question.consistency === "both_agree");
        const expanded = ordered.filter((question) => question.consistency !== "both_agree");

        return (
          <section className="question-list-group" key={section.id} data-section-id={section.id}>
            <SectionHeader
              section={section}
              questionCount={questions.length}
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
            />

            {expanded.map(renderItem)}

            {agreed.length > 0 ? (
              <details className="question-list-agreed">
                <summary>
                  <Check size={12} /> 已一致（{agreed.length}）
                </summary>
                <div className="question-list-agreed-list">{agreed.map(renderItem)}</div>
              </details>
            ) : null}

            {questions.length === 0 ? (
              <p className="hint question-list-empty">本节暂无题目</p>
            ) : null}
          </section>
        );
      })}
    </aside>
  );
}
