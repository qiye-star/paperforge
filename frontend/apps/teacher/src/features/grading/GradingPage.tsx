/**
 * 批改台 `/assignments/:assignmentId`（docs/plan/13 Task 15 + Task 16，画板 J-Grading；壳内路由）。
 *
 * 组件树：
 *   GradingPage（容器：路由参数、URL 里的页签与选中项、顶部动作与提示）
 *   ├─ PageHeader（标题 + 状态 + 班级 / 已交 / 截止；「驳回全部自动给分」「批量发布」）
 *   ├─ GradingNotices（批改队列暂停 +「恢复」、自动给分失败 +「重新自动给分」、作业已关闭）
 *   ├─ SegmentedControl 三个页签：按题目批改（默认）/ 按学生批改 / 报表
 *   ├─ QuestionView（题目列表 → 逐份作答 AnswerCard{AnswerContent, ScorePanel} → 本题统计）
 *   ├─ StudentView（学生列表 → 整卷 AnswerCard × N + 整卷评语）
 *   └─ ReportView（班级报表）
 *   逐题评语框、整卷评语框旁各接一个 CommentTemplatePicker（常用评语，含管理对话框 CommentTemplateManager）
 *
 * - 页签与选中项进 URL（`?view=students&student=…`、`?question=…`），刷新 / 前进后退复现同一视图；两个视图的默认选中
 *   （第一道「需要批改」的题 / 排序第一名学生）都由视图自己 `replace` 进 URL。
 * - 批量发布：将发布 = `reviewed`、跳过 = 已交未复核（`publishPlan`）；没有 `reviewed` 时禁用；
 *   **作业关闭不禁用**（R13：关闭后仍可发布）。
 * - 作业关闭（13 审查 I3）：除批量发布外的写操作入口（驳回全部、重新自动给分、各视图的改分 / 采纳 / 整题采纳 /
 *   整卷采纳 / 整卷评语）一律禁用并带 `title` 说明，`closed` 往下传给两个批改视图。
 * - 驳回全部是逐份串行请求；中途失败时（13 审查 M8）行内提示已驳回几份、失败在哪一份，并失效提交列表与按题目缓存。
 * - 批改队列暂停读 `getGradingQueue`（按租户，不是按作业）。
 * - 所有写操作之后只等失效重取（`@jianti/api-client` 的 hook 负责），不做本地修补。
 * - 文案一律「自动给分」「评语」，不出现「AI」（09b 增补）。
 */
import {
  ApiError,
  fetchQuestionAnswers,
  qk,
  useAssignment,
  useAssignmentReport,
  useAssignmentSubmissions,
  useGradingQueue,
  usePublishAssignment,
  useRejectAiScores,
  useResumeGradingQueue,
  useRetrySubmissionGrading,
} from "@jianti/api-client";
import { ConfirmDialog, EmptyState, PageHeader, SegmentedControl, SkeletonRows, useToast } from "@jianti/ui";
import { useQueries, useQueryClient } from "@tanstack/react-query";
import { ClipboardCheck } from "lucide-react";
import { useCallback, useMemo, useState } from "react";
import { Link, useParams, useSearchParams } from "react-router";

import {
  ASSIGNMENT_STATUS_LABELS,
  CLOSED_WRITE_HINT,
  describeGradingError,
  parseView,
  publishPlan,
  rejectableSubmissions,
  retryableSubmissions,
  submittedCount,
  type GradingView,
} from "./gradingModel";
import { CommentTemplatePicker } from "./CommentTemplatePicker";
import { QuestionView } from "./QuestionView";
import type { CommentToolsApi } from "./ScorePanel";
import { ReportView } from "./ReportView";
import { RetryView } from "./RetryView";
import { StudentView } from "./StudentView";

import "./grading.css";

function formatDue(iso: string | null): string {
  if (!iso) return "不限截止";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "不限截止";
  const pad = (value: number) => String(value).padStart(2, "0");
  return `截止 ${date.getMonth() + 1}月${date.getDate()}日 ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

/** 评语模板：单题评语框旁、整卷评语框旁各一个「常用评语」（模块级函数，引用稳定）。 */
function renderQuestionTemplates(api: CommentToolsApi) {
  return <CommentTemplatePicker kind="question" disabled={api.disabled} title={api.title} onInsert={api.insert} focusInput={api.focusInput} />;
}
function renderSubmissionTemplates(api: CommentToolsApi) {
  return <CommentTemplatePicker kind="submission" disabled={api.disabled} title={api.title} onInsert={api.insert} focusInput={api.focusInput} />;
}

export function GradingPage() {
  const { assignmentId = "" } = useParams();
  const [searchParams, setSearchParams] = useSearchParams();
  const view = parseView(searchParams.get("view"));
  const toast = useToast();
  const queryClient = useQueryClient();

  const assignmentQuery = useAssignment(assignmentId);
  const submissionsQuery = useAssignmentSubmissions(assignmentId);
  const reportQuery = useAssignmentReport(assignmentId);
  const queueQuery = useGradingQueue();
  const publish = usePublishAssignment();
  const reject = useRejectAiScores();
  const retry = useRetrySubmissionGrading();
  const resume = useResumeGradingQueue();

  const assignment = assignmentQuery.data;
  const items = useMemo(() => assignment?.items ?? [], [assignment]);
  const rows = useMemo(() => submissionsQuery.data ?? [], [submissionsQuery.data]);

  // 按题目视图的每题作答：与 `useQuestionAnswers` 同一缓存键，左栏的逐题待复核数也从这里来。
  const answerQueries = useQueries({
    queries: items.map((item) => ({
      queryKey: qk.questionAnswers(assignmentId, item.questionId, null),
      queryFn: () => fetchQuestionAnswers(assignmentId, item.questionId, null),
      enabled: view === "questions",
    })),
  });
  const answersByQuestion = useMemo(
    () => new Map(items.map((item, index) => [item.questionId, answerQueries[index]?.data])),
    [items, answerQueries],
  );

  const [confirming, setConfirming] = useState<"publish" | "reject" | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  const patchParams = useCallback(
    (patch: Record<string, string | null>, options?: { replace?: boolean }) => {
      setSearchParams(
        (previous) => {
          const next = new URLSearchParams(previous);
          for (const [key, value] of Object.entries(patch)) {
            if (value === null) next.delete(key);
            else next.set(key, value);
          }
          return next;
        },
        { replace: options?.replace ?? false },
      );
    },
    [setSearchParams],
  );
  const selectSubmission = useCallback(
    (submissionId: string, options?: { replace?: boolean }) => patchParams({ student: submissionId }, options),
    [patchParams],
  );
  const selectQuestion = useCallback(
    (questionId: string, options?: { replace?: boolean }) => patchParams({ question: questionId }, options),
    [patchParams],
  );

  if (assignmentQuery.isError) {
    const notFound = assignmentQuery.error instanceof ApiError && assignmentQuery.error.code === "not_found";
    return (
      <div className="page-shell grading-page">
        <EmptyState
          title={notFound ? "找不到这份作业" : "作业加载失败"}
          description={describeGradingError(assignmentQuery.error)}
          action={<Link className="btn" to="/assignments">返回作业列表</Link>}
        />
      </div>
    );
  }
  if (!assignment) {
    return (
      <div className="page-shell grading-page">
        <SkeletonRows rows={4} variant="doc" label="正在加载作业" />
      </div>
    );
  }

  const plan = publishPlan(rows);
  const rejectable = rejectableSubmissions(rows);
  // 只统计还能重试的（`ai_graded`）；已复核 / 已发布的失败提交不再提示（后端对它们重试是 409）。
  const failedRows = retryableSubmissions(rows);
  const queue = queueQuery.data;
  const closed = assignment.status === "closed";

  async function confirmPublish() {
    setActionError(null);
    try {
      const unreviewed = plan.skip; // 与确认弹窗同口径：已交卷但还没复核完的
      const result = await publish.mutateAsync({ assignmentId });
      setConfirming(null);
      // 服务端的 skipped 还包括没交卷的提交；分开说，避免弹窗写「跳过 0 份」、提示条却写「跳过 1 份未复核」。
      const notSubmitted = Math.max(result.skipped.length - unreviewed, 0);
      const notes = [
        unreviewed > 0 ? `${unreviewed} 份还没复核` : null,
        notSubmitted > 0 ? `${notSubmitted} 份还没交` : null,
      ].filter(Boolean);
      toast({
        kind: "done",
        text: notes.length > 0 ? `已发布 ${result.published} 份，另有 ${notes.join("、")}，未发布` : `已发布 ${result.published} 份`,
      });
    } catch (error) {
      setActionError(describeGradingError(error));
    }
  }

  async function confirmReject() {
    if (closed) return;
    setActionError(null);
    let total = 0;
    let done = 0;
    for (const row of rejectable) {
      try {
        const result = await reject.mutateAsync({ submissionId: row.id, assignmentId });
        total += result.rejected;
        done += 1;
      } catch (error) {
        // 中途失败（审查 M8）：前面已驳回的份数是真的生效了，要让老师知道停在哪一份；
        // 失败那份没有走 onSuccess，这里补一次失效，让「驳回全部」的可驳回数与各视图跟上服务端。
        void queryClient.invalidateQueries({ queryKey: ["assignments", assignmentId, "submissions"] });
        void queryClient.invalidateQueries({ queryKey: ["assignments", assignmentId, "questions"] });
        const reason = describeGradingError(error);
        const where = `第 ${done + 1} 份（${row.student.name}）`;
        if (done === 0) {
          // 一份都没动：留在确认框里提示，老师可以直接再试。
          setActionError(`${where}驳回失败：${reason}`);
        } else {
          setConfirming(null);
          setActionError(`已驳回 ${done} 份（共 ${total} 道题），${where}驳回失败：${reason}；其余 ${rejectable.length - done - 1} 份未处理。`);
        }
        return;
      }
    }
    setConfirming(null);
    toast({ kind: "notice", text: `已驳回 ${total} 道题的自动给分，等你手动打分` });
  }

  async function retryFailed() {
    if (closed) return;
    setActionError(null);
    try {
      for (const row of failedRows) await retry.mutateAsync({ submissionId: row.id, assignmentId });
      toast({ kind: "done", text: `已重新提交 ${failedRows.length} 份自动给分` });
    } catch (error) {
      setActionError(describeGradingError(error));
    }
  }

  async function resumeQueue() {
    setActionError(null);
    try {
      await resume.mutateAsync();
      toast({ kind: "done", text: "批改队列已恢复" });
    } catch (error) {
      setActionError(describeGradingError(error));
    }
  }

  return (
    <div className="page-shell grading-page">
      <p className="eyebrow">教学 / 作业批改</p>
      <PageHeader
        className="grading-header"
        title={assignment.title}
        icon={<ClipboardCheck size={20} strokeWidth={1.75} />}
        summary={
          <span className="grading-summary">
            <span className={closed ? "tag" : "tag info"} data-assignment-status={assignment.status}>
              {ASSIGNMENT_STATUS_LABELS[assignment.status]}
            </span>
            <span>{assignment.classes.map((klass) => klass.name).join("、") || "未选班级"}</span>
            <span>
              已提交 {submittedCount(rows)} / {rows.length}
            </span>
            <span>{formatDue(assignment.dueAt)}</span>
            <span>作业码 {assignment.code}</span>
          </span>
        }
        actions={
          <>
            <button
              type="button"
              className="btn btn-danger-soft"
              data-action="reject-all"
              disabled={closed || rejectable.length === 0}
              title={closed ? CLOSED_WRITE_HINT : undefined}
              onClick={() => {
                setActionError(null);
                setConfirming("reject");
              }}
            >
              驳回全部自动给分
            </button>
            <span className="grading-publish-plan" data-publish={plan.publish} data-skip={plan.skip}>
              将发布 {plan.publish} 份 · 跳过 {plan.skip} 份
            </span>
            <button
              type="button"
              className="btn btn-primary"
              data-action="publish"
              disabled={plan.publish === 0 || publish.isPending}
              onClick={() => {
                setActionError(null);
                setConfirming("publish");
              }}
            >
              批量发布
            </button>
          </>
        }
      />

      <div className="grading-notices">
        {queue?.paused ? (
          <div className="grading-notice" role="status" data-notice="queue-paused">
            <span>批改队列已暂停，新交的主观题暂时不会自动给分。</span>
            <button type="button" className="btn btn-sm" disabled={resume.isPending} onClick={() => void resumeQueue()}>
              恢复
            </button>
          </div>
        ) : null}
        {failedRows.length > 0 ? (
          <div className="grading-notice" role="status" data-notice="grading-failed">
            <span>{failedRows.length} 份提交自动给分失败，这些题需要你手动打分，也可以重新自动给分。</span>
            <button
              type="button"
              className="btn btn-sm"
              disabled={closed || retry.isPending}
              title={closed ? CLOSED_WRITE_HINT : undefined}
              onClick={() => void retryFailed()}
            >
              重新自动给分
            </button>
          </div>
        ) : null}
        {closed ? (
          <div className="grading-notice is-neutral" role="status" data-notice="closed">
            <span>作业已关闭：学生不能再提交，也不能再改分；已复核的提交仍可发布。</span>
          </div>
        ) : null}
        {actionError && confirming === null ? (
          <p className="grading-inline-error" role="alert">{actionError}</p>
        ) : null}
      </div>

      <SegmentedControl<GradingView>
        id="grading-view"
        ariaLabel="批改视图"
        className="grading-tabs"
        value={view}
        onChange={(next) => patchParams({ view: next === "questions" ? null : next })}
        options={[
          { value: "questions", label: "按题目批改" },
          { value: "students", label: "按学生批改" },
          { value: "report", label: "报表" },
          { value: "retries", label: "重练" },
        ]}
      />

      {view === "questions" ? (
        <QuestionView
          assignmentId={assignmentId}
          items={items}
          answersByQuestion={answersByQuestion}
          report={reportQuery.data}
          selectedQuestionId={searchParams.get("question")}
          closed={closed}
          renderCommentTools={renderQuestionTemplates}
          onSelectQuestion={selectQuestion}
        />
      ) : view === "students" ? (
        <StudentView
          assignmentId={assignmentId}
          rows={rows}
          selectedSubmissionId={searchParams.get("student")}
          closed={closed}
          renderCommentTools={renderQuestionTemplates}
          renderPaperCommentTools={renderSubmissionTemplates}
          onSelectSubmission={selectSubmission}
        />
      ) : view === "retries" ? (
        <RetryView assignment={assignment} items={items} closed={closed} />
      ) : (
        <ReportView
          report={reportQuery.data}
          items={items}
          error={reportQuery.isError ? describeGradingError(reportQuery.error) : null}
        />
      )}

      <ConfirmDialog
        open={confirming === "publish"}
        title="批量发布成绩"
        message={`将发布 ${plan.publish} 份已复核的提交，跳过 ${plan.skip} 份还没复核完的。\n发布后学生才能看到成绩、答案和评语。`}
        confirmLabel="发布"
        pending={publish.isPending}
        error={confirming === "publish" ? actionError : null}
        onConfirm={() => void confirmPublish()}
        onCancel={() => setConfirming(null)}
      />
      <ConfirmDialog
        open={confirming === "reject"}
        title="驳回全部自动给分"
        message={`将清空 ${rejectable.length} 份提交里还没确认的自动给分，这些题改由你手动打分。\n自动给分的原始分与评语会保留，仍可参考。`}
        confirmLabel="驳回"
        tone="danger"
        pending={reject.isPending}
        error={confirming === "reject" ? actionError : null}
        onConfirm={() => void confirmReject()}
        onCancel={() => setConfirming(null)}
      />
    </div>
  );
}
