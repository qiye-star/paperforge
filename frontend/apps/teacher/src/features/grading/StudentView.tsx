/**
 * 按学生批改：左学生列表（状态、总分、待复核数）→ 右整卷逐题（同一给分栏）+ 整卷评语。
 *
 * - 列表来自 `useAssignmentSubmissions`（`SubmissionRowOut`，自带 `pendingCount`/`lowConfidenceCount`/`gradingFailed`）；
 *   待复核的学生前面是朱红圈计数。
 * - 右侧整卷来自 `useSubmissionForReview`；「整卷采纳」`adopt-all`、自动给分失败时「重新自动给分」、整卷评语 PATCH。
 * - 键盘 J/K/Enter 在这份整卷的题目之间移动 / 采纳。
 * - 13 审查 I1：URL 没有 `?student=`（或指向已不存在的提交）时默认选排序第一名，并立刻用 `replace` 把这名学生写进
 *   URL——列表按待复核数降序，整卷采纳后该生会排到后面，若只按排序回退，右侧整卷会自己换人。
 * - 13 审查 I3：`closed`（作业已关闭）时整卷采纳、重新自动给分、整卷评语、逐题改分 / 采纳全部禁用，Enter 不采纳。
 */
import {
  useAdoptAllAiScores,
  useRetrySubmissionGrading,
  useSubmissionForReview,
  useUpdateSubmissionComment,
} from "@jianti/api-client";
import type { SubmissionRow } from "@jianti/api-client";
import { EmptyState, SkeletonRows } from "@jianti/ui";
import { useEffect, useMemo, useState } from "react";

import { AnswerCard } from "./AnswerCard";
import {
  CLOSED_WRITE_HINT,
  describeGradingError,
  formatScore,
  isSubmittedStatus,
  QUESTION_TYPE_LABELS,
  rowPendingCount,
  sortSubmissionRows,
  SUBMISSION_STATUS_LABELS,
} from "./gradingModel";
import { useGradingKeys } from "./useGradingKeys";
import { useScoreActions } from "./useScoreActions";

export interface StudentViewProps {
  assignmentId: string;
  rows: readonly SubmissionRow[];
  selectedSubmissionId: string | null;
  /** 作业已关闭：写操作全部禁用。 */
  closed?: boolean;
  /** `replace: true` 用于默认选中——不新增历史记录。 */
  onSelectSubmission: (submissionId: string, options?: { replace?: boolean }) => void;
}

export function StudentView({
  assignmentId, rows, selectedSubmissionId, closed = false, onSelectSubmission,
}: StudentViewProps) {
  const sorted = useMemo(() => sortSubmissionRows(rows), [rows]);
  const selectedRow = sorted.find((row) => row.id === selectedSubmissionId) ?? sorted[0] ?? null;
  const fallbackId = selectedRow && selectedRow.id !== selectedSubmissionId ? selectedRow.id : null;

  // 默认选中的学生立刻固定进 URL；此后重取数据、排序变化都不会让右侧换人（审查 I1）。
  useEffect(() => {
    if (fallbackId) onSelectSubmission(fallbackId, { replace: true });
  }, [fallbackId, onSelectSubmission]);

  return (
    <div className="grading-columns grading-student-view">
      <nav className="card grading-rail" aria-label="学生">
        <div className="grading-rail-head">
          <b>学生</b>
          <span className="muted">红圈 = 有待复核</span>
        </div>
        <div className="grading-rail-list">
          {sorted.length === 0 ? <EmptyState title="这份作业还没有学生" /> : null}
          {sorted.map((row) => {
            const selected = row.id === selectedRow?.id;
            return (
              <button
                key={row.id}
                type="button"
                className={selected ? "grading-rail-item is-selected" : "grading-rail-item"}
                aria-current={selected ? "true" : undefined}
                data-submission-id={row.id}
                onClick={() => onSelectSubmission(row.id)}
              >
                <span
                  className={rowPendingCount(row) > 0 ? "grading-pending-count is-attention" : "grading-pending-count"}
                  aria-label={`待复核 ${rowPendingCount(row)}`}
                >
                  {rowPendingCount(row)}
                </span>
                <span className="grading-rail-text">
                  <span className="grading-rail-type">
                    {row.student.name}
                    <span className="muted"> {row.student.studentNo}</span>
                  </span>
                  <small>
                    {SUBMISSION_STATUS_LABELS[row.status]}
                    {row.gradingFailed ? " · 自动给分失败" : ""}
                    {row.lowConfidenceCount > 0 ? ` · 置信度低 ${row.lowConfidenceCount}` : ""}
                  </small>
                </span>
                <span className="grading-rail-rate">{formatScore(row.totalScore)}</span>
              </button>
            );
          })}
        </div>
      </nav>
      {selectedRow ? (
        <SubmissionPanel key={selectedRow.id} assignmentId={assignmentId} row={selectedRow} closed={closed} />
      ) : (
        <section className="card grading-main" aria-label="整卷">
          <EmptyState title="选择一名学生查看整卷" />
        </section>
      )}
    </div>
  );
}

function SubmissionPanel({ assignmentId, row, closed }: { assignmentId: string; row: SubmissionRow; closed: boolean }) {
  const lockTitle = closed ? CLOSED_WRITE_HINT : undefined;
  const query = useSubmissionForReview(row.id);
  const review = query.data;
  const actions = useScoreActions(assignmentId);
  const adoptAll = useAdoptAllAiScores();
  const retry = useRetrySubmissionGrading();
  const updateComment = useUpdateSubmissionComment();
  const [activeIndex, setActiveIndex] = useState(0);
  const [comment, setComment] = useState("");
  const [panelError, setPanelError] = useState<string | null>(null);
  const [commentSaved, setCommentSaved] = useState(false);

  useEffect(() => {
    setComment(review?.teacherComment ?? "");
  }, [review?.teacherComment]);

  const items = useMemo(() => review?.items ?? [], [review]);
  const clampedIndex = Math.min(activeIndex, Math.max(items.length - 1, 0));

  useGradingKeys({
    enabled: Boolean(review),
    count: items.length,
    activeIndex: clampedIndex,
    onMove: setActiveIndex,
    onAdopt: (index) => {
      const item = items[index];
      if (closed || !item || item.score.aiScore === null || item.score.confirmed) return;
      void actions.adopt(row.id, item.questionId);
    },
  });

  async function run(action: () => Promise<unknown>) {
    setPanelError(null);
    try {
      await action();
    } catch (error) {
      setPanelError(describeGradingError(error));
    }
  }

  const adoptable = items.filter((item) => item.score.aiScore !== null && !item.score.confirmed).length;
  const failed = row.gradingFailed || review?.grading?.status === "failed";
  const submitted = row.status !== "assigned" && row.status !== "in_progress";

  return (
    <section className="card grading-main" aria-label="整卷">
      <div className="grading-main-head">
        <b className="grading-main-title">{row.student.name}</b>
        <span className="muted">
          {row.className} · {SUBMISSION_STATUS_LABELS[row.status]} · 总分 {formatScore(review?.totalScore ?? row.totalScore)}
        </span>
        <span className="grading-spacer" />
        {failed ? (
          <button
            type="button"
            className="btn btn-sm"
            data-action="retry-grading"
            disabled={closed || retry.isPending}
            title={lockTitle}
            onClick={() => void run(() => retry.mutateAsync({ submissionId: row.id, assignmentId }))}
          >
            重新自动给分
          </button>
        ) : null}
        <button
          type="button"
          className="btn btn-sm"
          data-action="adopt-all"
          disabled={closed || adoptable === 0 || adoptAll.isPending}
          title={lockTitle}
          onClick={() => void run(() => adoptAll.mutateAsync({ submissionId: row.id, assignmentId }))}
        >
          整卷采纳{adoptable > 0 ? `（${adoptable}）` : ""}
        </button>
      </div>
      {panelError ? <p className="grading-inline-error" role="alert">{panelError}</p> : null}
      {!submitted ? (
        <EmptyState title="这名学生还没有交卷" />
      ) : query.isError ? (
        <p className="grading-inline-error" role="alert">{describeGradingError(query.error)}</p>
      ) : !review ? (
        <SkeletonRows rows={3} variant="question" label="正在加载整卷" />
      ) : (
        <>
          <div className="grading-answer-list">
            {items.map((item, index) => (
              <AnswerCard
                key={item.questionId}
                cardKey={item.questionId}
                studentName={row.student.name}
                heading={
                  <>
                    <b>第 {item.snapshot.number || item.position} 题</b>
                    <span className="muted">
                      {QUESTION_TYPE_LABELS[item.snapshot.type]} · {formatScore(item.maxScore)} 分
                    </span>
                  </>
                }
                answer={item.answer}
                score={item.score}
                maxScore={item.maxScore}
                active={index === clampedIndex}
                busy={actions.isBusy(row.id, item.questionId)}
                locked={closed}
                submitted={isSubmittedStatus(row.status)}
                error={actions.errorOf(row.id, item.questionId)}
                onActivate={() => setActiveIndex(index)}
                onAdopt={() => void actions.adopt(row.id, item.questionId)}
                onSetScore={(score, text) => void actions.setScore(row.id, item.questionId, score, text)}
              />
            ))}
          </div>
          <div className="grading-paper-comment">
            <label htmlFor="grading-paper-comment" className="grading-paper-comment-label">整卷评语</label>
            <textarea
              id="grading-paper-comment"
              maxLength={1000}
              rows={3}
              value={comment}
              disabled={closed}
              title={lockTitle}
              placeholder="写给这名学生的整卷评语，发布后学生可见"
              onChange={(event) => {
                setComment(event.target.value);
                setCommentSaved(false);
              }}
            />
            <div className="grading-paper-comment-actions">
              {commentSaved ? <span className="grading-saved" role="status">已保存</span> : null}
              <button
                type="button"
                className="btn btn-sm btn-primary"
                data-action="save-comment"
                disabled={closed || updateComment.isPending || comment === (review.teacherComment ?? "")}
                title={lockTitle}
                onClick={() =>
                  void run(async () => {
                    await updateComment.mutateAsync({ submissionId: row.id, assignmentId, teacherComment: comment });
                    setCommentSaved(true);
                  })
                }
              >
                保存评语
              </button>
            </div>
          </div>
        </>
      )}
    </section>
  );
}
