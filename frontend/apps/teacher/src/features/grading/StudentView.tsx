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
 * - 追加需求 1：整卷逐题列表把「客观题 · 已自动判分」（选择题且不需要老师处理）折成一组放在最后，默认收起（09c `Collapse`，
 *   组头显示题数与这名学生在这组的得分）；J/K 只在看得见的题之间移动（收起时跳过这组）。选择题的给分栏默认只读。
 * - 评语模板的预留插槽：逐题 `renderCommentTools`、整卷 `renderPaperCommentTools`（批改台接的是 `CommentTemplatePicker`）。
 */
import {
  useAdoptAllAiScores,
  useRetrySubmissionGrading,
  useSubmissionForReview,
  useUpdateSubmissionComment,
} from "@jianti/api-client";
import type { SubmissionReview, SubmissionRow } from "@jianti/api-client";
import { Collapse, EmptyState, SkeletonRows } from "@jianti/ui";
import { ChevronRight } from "lucide-react";
import { useEffect, useId, useMemo, useState, type ReactNode } from "react";

import { AnswerCard } from "./AnswerCard";
import type { CommentToolsRenderer } from "./ScorePanel";
import {
  appendComment,
  CLOSED_WRITE_HINT,
  describeGradingError,
  formatScore,
  isObjectiveType,
  isRetryableFailure,
  isSubmittedStatus,
  QUESTION_TYPE_LABELS,
  rowPendingCount,
  splitSubmissionRows,
  SUBMISSION_STATUS_LABELS,
} from "./gradingModel";
import { useGradingKeys } from "./useGradingKeys";
import { useScoreActions } from "./useScoreActions";

type ReviewItem = SubmissionReview["items"][number];

export interface StudentViewProps {
  assignmentId: string;
  rows: readonly SubmissionRow[];
  selectedSubmissionId: string | null;
  /** 作业已关闭：写操作全部禁用。 */
  closed?: boolean;
  /** `replace: true` 用于默认选中——不新增历史记录。 */
  onSelectSubmission: (submissionId: string, options?: { replace?: boolean }) => void;
  /** 评语模板插槽（预留）：逐题评语框旁。 */
  renderCommentTools?: CommentToolsRenderer;
  /** 评语模板插槽（预留）：整卷评语框旁。 */
  renderPaperCommentTools?: CommentToolsRenderer;
}

export function StudentView({
  assignmentId, rows, selectedSubmissionId, closed = false, onSelectSubmission, renderCommentTools, renderPaperCommentTools,
}: StudentViewProps) {
  const { todo, done, unsubmitted } = useMemo(() => splitSubmissionRows(rows), [rows]);
  // 已发布的学生只有老师主动点开复查（reviewingId）才停在右侧；否则（含地址栏里还固定着刚发布的人）
  // 自动换到下一个待批改的学生。
  const [reviewingId, setReviewingId] = useState<string | null>(null);
  const selectable = [...todo, ...unsubmitted, ...done.filter((row) => row.id === reviewingId)];
  const selectedRow = selectable.find((row) => row.id === selectedSubmissionId) ?? todo[0] ?? unsubmitted[0] ?? done[0] ?? null;
  // 选中的是已批改的学生（复查）时，已批改一组自动展开；老师也可以自己点开 / 收起。
  const [doneOpen, setDoneOpen] = useState(false);
  const selectedIsDone = done.some((row) => row.id === selectedRow?.id);
  const doneExpanded = doneOpen || selectedIsDone;
  const fallbackId = selectedRow && selectedRow.id !== selectedSubmissionId ? selectedRow.id : null;

  // 默认选中的学生立刻固定进 URL；此后重取数据、排序变化都不会让右侧换人（审查 I1）。
  useEffect(() => {
    if (fallbackId) onSelectSubmission(fallbackId, { replace: true });
  }, [fallbackId, onSelectSubmission]);

  const renderRailItem = (row: SubmissionRow) => {
    const selected = row.id === selectedRow?.id;
    return (
      <button
        key={row.id}
        type="button"
        className={selected ? "grading-rail-item is-selected" : "grading-rail-item"}
        aria-current={selected ? "true" : undefined}
        data-submission-id={row.id}
        onClick={() => {
          setReviewingId(row.status === "published" ? row.id : null);
          onSelectSubmission(row.id);
        }}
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
            {isRetryableFailure(row) ? " · 自动给分失败" : ""}
            {row.lowConfidenceCount > 0 ? ` · 置信度低 ${row.lowConfidenceCount}` : ""}
          </small>
        </span>
        <span className="grading-rail-rate">{formatScore(row.totalScore)}</span>
      </button>
    );
  };

  return (
    <div className="grading-columns grading-student-view">
      <nav className="card grading-rail" aria-label="学生">
        <div className="grading-rail-head">
          <b>学生</b>
          <span className="muted">红圈 = 有待复核</span>
        </div>
        <div className="grading-rail-list">
          {rows.length === 0 ? <EmptyState title="这份作业还没有学生" /> : null}
          {todo.length === 0 && (done.length > 0 || unsubmitted.length > 0) ? (
            <p className="muted grading-rail-empty">{done.length > 0 ? "已交的学生都已发布" : "还没有学生提交"}</p>
          ) : null}
          {todo.map((row) => renderRailItem(row))}
          {done.length > 0 ? (
            <div className="grading-rail-done" data-group="done">
              <button
                type="button"
                className="grading-rail-group"
                aria-expanded={doneExpanded}
                aria-controls="grading-rail-done-list"
                disabled={selectedIsDone}
                onClick={() => setDoneOpen((open) => !open)}
              >
                <ChevronRight size={14} className={doneExpanded ? "chev is-open" : "chev"} aria-hidden="true" />
                已批改 <span className="muted">{done.length}</span>
              </button>
              <Collapse open={doneExpanded} id="grading-rail-done-list">
                {done.map((row) => renderRailItem(row))}
              </Collapse>
            </div>
          ) : null}
          {unsubmitted.length > 0 ? (
            <div className="grading-rail-unsubmitted" data-group="unsubmitted">
              <p className="grading-rail-group is-static">
                未提交 <span className="muted">{unsubmitted.length}</span>
              </p>
              {unsubmitted.map((row) => renderRailItem(row))}
            </div>
          ) : null}
        </div>
      </nav>
      {selectedRow ? (
        <SubmissionPanel
          key={selectedRow.id}
          assignmentId={assignmentId}
          row={selectedRow}
          closed={closed}
          renderCommentTools={renderCommentTools}
          renderPaperCommentTools={renderPaperCommentTools}
        />
      ) : (
        <section className="card grading-main" aria-label="整卷">
          <EmptyState title="选择一名学生查看整卷" />
        </section>
      )}
    </div>
  );
}

interface SubmissionPanelProps {
  assignmentId: string;
  row: SubmissionRow;
  closed: boolean;
  renderCommentTools?: CommentToolsRenderer;
  renderPaperCommentTools?: CommentToolsRenderer;
}

function SubmissionPanel({ assignmentId, row, closed, renderCommentTools, renderPaperCommentTools }: SubmissionPanelProps) {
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
  const submitted = isSubmittedStatus(row.status);
  // 客观题组：选择题且不需要老师处理（已交且 needsReview 的选择题留在上面）。
  const { grading, objective } = useMemo(() => {
    const needs: ReviewItem[] = [];
    const auto: ReviewItem[] = [];
    for (const item of items) {
      (isObjectiveType(item.snapshot.type) && !(submitted && item.score.needsReview) ? auto : needs).push(item);
    }
    return { grading: needs, objective: auto };
  }, [items, submitted]);
  const [objectiveOpen, setObjectiveOpen] = useState(false);
  const objectiveGroupId = useId();
  // 键盘可达的题：需要批改的 + 展开时的客观题组。
  const navigable = useMemo(() => (objectiveOpen ? [...grading, ...objective] : grading), [grading, objective, objectiveOpen]);
  const clampedIndex = Math.min(activeIndex, Math.max(navigable.length - 1, 0));

  useGradingKeys({
    enabled: Boolean(review),
    count: navigable.length,
    activeIndex: clampedIndex,
    onMove: setActiveIndex,
    onAdopt: (index) => {
      const item = navigable[index];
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
  // 「重新自动给分」只给还处于 ai_graded 的失败提交（已复核 / 已发布的重试会 409）。
  const failed = row.status === "ai_graded" && (row.gradingFailed || review?.grading?.status === "failed");
  const objectiveEarned = objective.reduce((sum, item) => sum + (item.score.score ?? 0), 0);
  const objectiveMax = objective.reduce((sum, item) => sum + item.maxScore, 0);

  function renderItem(item: ReviewItem, index: number): ReactNode {
    return (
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
        submitted={submitted}
        error={actions.errorOf(row.id, item.questionId)}
        objective={
          isObjectiveType(item.snapshot.type)
            ? { choiceKeys: item.answer.choiceKeys, correctAnswer: item.snapshot.answer }
            : null
        }
        renderCommentTools={renderCommentTools}
        onActivate={() => setActiveIndex(index)}
        onAdopt={() => void actions.adopt(row.id, item.questionId)}
        onSetScore={(score, text) => void actions.setScore(row.id, item.questionId, score, text)}
      />
    );
  }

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
            {grading.map((item, index) => renderItem(item, index))}
            {objective.length > 0 ? (
              <div className="grading-objective-group">
                <button
                  type="button"
                  className="grading-objective-toggle"
                  data-group="objective"
                  aria-expanded={objectiveOpen}
                  aria-controls={objectiveGroupId}
                  onClick={() => setObjectiveOpen((open) => !open)}
                >
                  <ChevronRight size={14} aria-hidden="true" className="grading-rail-group-chevron" />
                  <span>客观题 · 已自动判分</span>
                  <span className="muted">
                    {objective.length} 题 · 得分 {formatScore(objectiveEarned)} / {formatScore(objectiveMax)}
                  </span>
                </button>
                <Collapse open={objectiveOpen} id={objectiveGroupId} className="grading-objective-body">
                  {objective.map((item, index) => renderItem(item, grading.length + index))}
                </Collapse>
              </div>
            ) : null}
          </div>
          <div className="grading-paper-comment">
            <div className="grading-paper-comment-head">
              <label htmlFor="grading-paper-comment" className="grading-paper-comment-label">整卷评语</label>
              {renderPaperCommentTools ? (
                <span className="grading-comment-tools">
                  {renderPaperCommentTools({
                    insert: (text) => {
                      setComment((current) => appendComment(current, text));
                      setCommentSaved(false);
                    },
                    disabled: closed,
                    title: lockTitle,
                    focusInput: () => document.getElementById("grading-paper-comment")?.focus(),
                  })}
                </span>
              ) : null}
            </div>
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
