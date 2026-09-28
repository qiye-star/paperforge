/**
 * 按题目批改（默认视图，画板 J-Grading）：左题目列表 → 中逐份作答（每份自带给分栏）→ 右本题统计。
 *
 * - 左栏每题的待复核数来自该题的按题目视图（`useQuestionAnswers` 同一缓存键，页面用 `useQueries` 一次取齐）——
 *   `AssignmentDetailOut` 没有逐题待复核计数（缺字段，见报告）；有待复核的题号用朱红红圈 `QuestionNumber`。
 * - 中栏筛选「全部 / 待复核 / 已确认」；「整题一键采纳」走 `POST /assignments/{id}/questions/{qid}/adopt`。
 * - 键盘 J/K/Enter 在当前筛选后的作答里移动 / 采纳（`useGradingKeys`）。
 * - `closed`（作业已关闭，13 审查 I3）：改分 / 采纳 / 整题采纳全部禁用，Enter 不采纳；J/K 照常移动。
 * - 默认选中第一题（URL 无 `?question=`）是安全的：题目按 `position` 固定排序，不随批改进度重排（审查 I1 已核对）。
 */
import { useAdoptQuestionAiScores } from "@jianti/api-client";
import type { AssignmentReport, QuestionAnswers } from "@jianti/api-client";
import { EmptyState, MathText, QuestionNumber, SegmentedControl, SkeletonRows } from "@jianti/ui";
import { useEffect, useMemo, useState } from "react";

import { AnswerCard } from "./AnswerCard";
import {
  adoptableCount,
  CLOSED_WRITE_HINT,
  describeGradingError,
  filterAnswers,
  formatRate,
  formatScore,
  isWeakRate,
  isSubmittedStatus,
  pendingCount,
  QUESTION_TYPE_LABELS,
  type AnswerFilter,
  type AssignmentItem,
} from "./gradingModel";
import { useGradingKeys } from "./useGradingKeys";
import { useScoreActions } from "./useScoreActions";

export interface QuestionViewProps {
  assignmentId: string;
  items: readonly AssignmentItem[];
  answersByQuestion: ReadonlyMap<string, QuestionAnswers | undefined>;
  report: AssignmentReport | undefined;
  selectedQuestionId: string;
  /** 作业已关闭：写操作全部禁用。 */
  closed?: boolean;
  onSelectQuestion: (questionId: string) => void;
}

export function QuestionView({
  assignmentId, items, answersByQuestion, report, selectedQuestionId, closed = false, onSelectQuestion,
}: QuestionViewProps) {
  const item = items.find((candidate) => candidate.questionId === selectedQuestionId) ?? items[0];
  const data = item ? answersByQuestion.get(item.questionId) : undefined;
  const [filter, setFilter] = useState<AnswerFilter>("all");
  const [activeIndex, setActiveIndex] = useState(0);
  const [adoptError, setAdoptError] = useState<string | null>(null);
  const actions = useScoreActions(assignmentId);
  const adoptQuestion = useAdoptQuestionAiScores();

  const answers = useMemo(() => data?.answers ?? [], [data]);
  const visible = useMemo(() => filterAnswers(answers, filter), [answers, filter]);
  const reportByQuestion = useMemo(
    () => new Map((report?.questions ?? []).map((question) => [question.questionId, question])),
    [report],
  );

  // 换题 / 换筛选 → 回到第一份。
  useEffect(() => {
    setActiveIndex(0);
    setAdoptError(null);
  }, [item?.questionId, filter]);
  const clampedIndex = Math.min(activeIndex, Math.max(visible.length - 1, 0));

  useGradingKeys({
    enabled: Boolean(item),
    count: visible.length,
    activeIndex: clampedIndex,
    onMove: setActiveIndex,
    onAdopt: (index) => {
      const row = visible[index];
      if (closed || !row || !item || row.score.aiScore === null || row.score.confirmed) return;
      void actions.adopt(row.submissionId, item.questionId);
    },
  });

  if (!item) return <EmptyState title="这份作业没有题目" />;

  const pending = pendingCount(answers);
  const adoptable = adoptableCount(answers);
  const itemReport = reportByQuestion.get(item.questionId);

  async function adoptWholeQuestion() {
    if (!item || closed) return;
    setAdoptError(null);
    try {
      await adoptQuestion.mutateAsync({ assignmentId, questionId: item.questionId });
    } catch (error) {
      setAdoptError(describeGradingError(error));
    }
  }

  return (
    <div className="grading-columns grading-question-view">
      <nav className="card grading-rail" aria-label="题目">
        <div className="grading-rail-head">
          <b>题目</b>
          <span className="muted">红圈 = 有待复核</span>
        </div>
        <div className="grading-rail-list">
          {items.map((candidate) => {
            const rows = answersByQuestion.get(candidate.questionId)?.answers;
            const candidatePending = rows ? pendingCount(rows) : 0;
            const confirmed = rows ? rows.length - candidatePending : 0;
            const rate = reportByQuestion.get(candidate.questionId)?.rate ?? null;
            const selected = candidate.questionId === item.questionId;
            return (
              <button
                key={candidate.questionId}
                type="button"
                className={selected ? "grading-rail-item is-selected" : "grading-rail-item"}
                aria-current={selected ? "true" : undefined}
                data-question-id={candidate.questionId}
                data-pending={candidatePending}
                onClick={() => onSelectQuestion(candidate.questionId)}
              >
                <QuestionNumber
                  value={candidate.snapshot.number || candidate.position}
                  tone={candidatePending > 0 ? "attention" : "neutral"}
                  selected={selected}
                />
                <span className="grading-rail-text">
                  <span className="grading-rail-type">{QUESTION_TYPE_LABELS[candidate.snapshot.type]}</span>
                  <small>
                    {rows === undefined
                      ? "加载中…"
                      : candidatePending > 0
                        ? `待复核 ${candidatePending} · 已确认 ${confirmed}`
                        : `已确认 ${confirmed}`}
                  </small>
                </span>
                <span className={isWeakRate(rate) ? "grading-rail-rate is-weak" : "grading-rail-rate"}>
                  {rate === null ? "—" : formatRate(rate)}
                </span>
              </button>
            );
          })}
        </div>
      </nav>

      <section className="card grading-main" aria-label="作答">
        <div className="grading-main-head">
          <b className="grading-main-title">
            第 {item.snapshot.number || item.position} 题 · {QUESTION_TYPE_LABELS[item.snapshot.type]}
          </b>
          <span className="muted">{formatScore(item.maxScore)} 分</span>
          <span className="grading-spacer" />
          <SegmentedControl<AnswerFilter>
            id="grading-answer-filter"
            ariaLabel="作答筛选"
            size="sm"
            value={filter}
            onChange={setFilter}
            options={[
              { value: "all", label: "全部", count: answers.length },
              { value: "pending", label: "待复核", count: pending, tone: pending > 0 ? "attention" : undefined },
              { value: "confirmed", label: "已确认", count: answers.length - pending },
            ]}
          />
          <button
            type="button"
            className="btn btn-sm"
            data-action="adopt-question"
            disabled={closed || adoptable === 0 || adoptQuestion.isPending}
            title={closed ? CLOSED_WRITE_HINT : undefined}
            onClick={() => void adoptWholeQuestion()}
          >
            整题一键采纳{adoptable > 0 ? `（${adoptable}）` : ""}
          </button>
        </div>
        <div className="grading-stem">
          <MathText text={item.snapshot.stem} />
          {item.snapshot.options.length > 0 ? (
            <ul className="grading-stem-options">
              {item.snapshot.options.map((option) => (
                <li key={option.key}>
                  <b>{option.key}.</b> <MathText text={option.content} />
                </li>
              ))}
            </ul>
          ) : null}
          <p className="grading-reference">
            <span className="muted">参考答案</span>{" "}
            {item.snapshot.answer ? <MathText text={item.snapshot.answer} /> : <span className="muted">无标准答案</span>}
          </p>
        </div>
        {adoptError ? <p className="grading-inline-error" role="alert">{adoptError}</p> : null}
        <div className="grading-answer-grid">
          {data === undefined ? (
            <SkeletonRows rows={3} variant="question" label="正在加载作答" />
          ) : visible.length === 0 ? (
            <EmptyState title={filter === "pending" ? "这道题没有待复核的作答" : "还没有已提交的作答"} />
          ) : (
            visible.map((row, index) => (
              <AnswerCard
                key={row.submissionId}
                cardKey={row.submissionId}
                studentName={row.student.name}
                heading={
                  <>
                    <b>{row.student.name}</b>
                    <span className="muted">{row.student.studentNo}</span>
                  </>
                }
                answer={row.answer}
                score={row.score}
                submitted={isSubmittedStatus(row.status)}
                maxScore={item.maxScore}
                active={index === clampedIndex}
                busy={actions.isBusy(row.submissionId, item.questionId)}
                locked={closed}
                error={actions.errorOf(row.submissionId, item.questionId)}
                onActivate={() => setActiveIndex(index)}
                onAdopt={() => void actions.adopt(row.submissionId, item.questionId)}
                onSetScore={(score, comment) => void actions.setScore(row.submissionId, item.questionId, score, comment)}
              />
            ))
          )}
        </div>
      </section>

      <aside className="card grading-aside" aria-label="本题统计">
        <div className="grading-aside-head">
          <b>本题统计</b>
        </div>
        <div className="grading-aside-body">
          <div className="grading-stat-pair">
            <div>
              <span className="muted">已评得分</span>
              <span>
                <b className="grading-stat-number">{itemReport ? formatScore(itemReport.earned) : "—"}</b>
                <span className="muted"> / {itemReport ? formatScore(itemReport.maximum) : "—"}</span>
              </span>
            </div>
            <div>
              <span className="muted">得分率</span>
              <b className={isWeakRate(itemReport?.rate) ? "grading-stat-number is-weak" : "grading-stat-number"}>
                {formatRate(itemReport?.rate ?? null)}
              </b>
            </div>
          </div>
          <p className="muted grading-aside-note">
            {pending > 0 ? `本题还有 ${pending} 份待复核。` : "本题的作答都已确认。"}按 J / K 切换上一份、下一份，Enter 采纳。
          </p>
        </div>
      </aside>
    </div>
  );
}
