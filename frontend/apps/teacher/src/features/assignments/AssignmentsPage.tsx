/**
 * `/assignments` 作业列表（docs/plan/13 Task 14）。
 *
 * - 页头 `PageHeader`「作业批改」+ 摘要（进行中份数、待复核份数——后者 > 0 时用朱红状态点，「需要老师处理」）。
 * - 按状态分两组：进行中（`active` 与 `draft`）/ 已关闭（`closed`）；服务端已按 active → draft → closed、最近更新在前排好。
 * - 关闭 / 重新开放走 09c `ConfirmDialog`，成功后 Toast；列表数字只来自失效后的重新请求（hook 负责失效，这里不做本地修补）。
 * - 计数口径按 R31：「待复核」只认 `counts.toReview`。
 * - 关闭的作业不做反向限制（R13：关闭后仍可发布，发布在批改台 `/assignments/:id`，由另一任务落地）。
 */
import { useState } from "react";
import { Link } from "react-router";
import { ClipboardCheck } from "lucide-react";
import { ConfirmDialog, EmptyState, PageHeader, SkeletonRows, useToast } from "@jianti/ui";
import {
  useAssignments,
  useCloseAssignment,
  useReopenAssignment,
  useSetAssignmentJoinCode,
  type AssignmentSummary,
} from "@jianti/api-client";

import { describeAssignmentError } from "./assignmentModel";
import { AssignmentTable } from "./AssignmentTable";

import "./assignments.css";

/** 服务端 `pageSize` 上限 100；一位老师的作业一页通常就够，超过时再翻页。 */
const PAGE_SIZE = 100;

export function AssignmentsPage() {
  const [page, setPage] = useState(1);
  const query = useAssignments({ page, pageSize: PAGE_SIZE });
  const closeMutation = useCloseAssignment();
  const reopenMutation = useReopenAssignment();
  const joinCodeMutation = useSetAssignmentJoinCode();
  const toast = useToast();
  // 对话框退场动画期间仍要显示同一份作业的文案：目标与开合分开记。
  const [target, setTarget] = useState<AssignmentSummary | null>(null);
  const [confirmOpen, setConfirmOpen] = useState(false);

  const items = query.data?.items ?? [];
  const pagination = query.data?.pagination;
  const active = items.filter((item) => item.status !== "closed");
  const closed = items.filter((item) => item.status === "closed");
  const toReviewTotal = items.reduce((sum, item) => sum + item.counts.toReview, 0);

  const closing = target !== null && target.status !== "closed";
  const mutation = closing ? closeMutation : reopenMutation;

  function openConfirm(assignment: AssignmentSummary) {
    closeMutation.reset();
    reopenMutation.reset();
    setTarget(assignment);
    setConfirmOpen(true);
  }

  function confirm() {
    if (!target) return;
    const { id, title } = target;
    mutation.mutate(id, {
      onSuccess: () => {
        toast({ kind: "done", text: closing ? `已关闭「${title}」` : `已重新开放「${title}」` });
        setConfirmOpen(false);
      },
    });
  }

  function toggleJoinCode(assignment: AssignmentSummary) {
    const enabled = !assignment.joinCodeEnabled;
    joinCodeMutation.mutate(
      { assignmentId: assignment.id, enabled },
      {
        onSuccess: () =>
          toast({ kind: "done", text: enabled ? `学生现在可以凭作业码领取「${assignment.title}」` : "已关闭凭码领取，已领到的学生不受影响" }),
        onError: (error) => toast({ kind: "notice", text: describeAssignmentError(error) }),
      },
    );
  }

  async function copyCode(code: string) {
    try {
      await navigator.clipboard.writeText(code);
      toast({ kind: "done", text: `已复制作业码 ${code}` });
    } catch {
      toast({ kind: "notice", text: "没能复制，请手动选中作业码" });
    }
  }

  return (
    <div className="assignments-page">
      <PageHeader
        title="作业批改"
        icon={<ClipboardCheck size={20} strokeWidth={1.75} />}
        summary={
          query.data ? (
            <span className="assignments-summary" aria-label="作业概况">
              <span>
                <b>{active.length}</b> 份进行中
              </span>
              <span className={toReviewTotal > 0 ? "pip attention" : "pip"}>
                <b>{toReviewTotal}</b> 份待复核
              </span>
              <span>
                <b>{closed.length}</b> 份已关闭
              </span>
            </span>
          ) : null
        }
        actions={
          <Link className="btn" to="/papers">
            去卷库布置
          </Link>
        }
      />

      {query.isLoading ? (
        <SkeletonRows rows={4} variant="doc" label="正在加载作业" />
      ) : query.isError ? (
        <p className="assignments-error" role="alert">
          作业列表加载失败：{describeAssignmentError(query.error)}
          <button type="button" className="btn btn-sm" onClick={() => void query.refetch()}>
            重试
          </button>
        </p>
      ) : items.length === 0 ? (
        <EmptyState
          className="assignments-empty"
          title="还没有布置过作业"
          description="在卷库选一份试卷，点「布置为作业」，选班级和截止时间即可。"
          action={
            <Link className="btn btn-primary" to="/papers">
              去卷库
            </Link>
          }
        />
      ) : (
        <>
          {active.length > 0 && (
            <AssignmentTable title="进行中" items={active} onCopyCode={copyCode} onToggleJoinCode={toggleJoinCode} onToggleStatus={openConfirm} />
          )}
          {closed.length > 0 && (
            <AssignmentTable title="已关闭" items={closed} onCopyCode={copyCode} onToggleJoinCode={toggleJoinCode} onToggleStatus={openConfirm} />
          )}
          {pagination && pagination.pageCount > 1 && (
            <nav className="assignments-pager" aria-label="翻页">
              <button type="button" className="btn btn-sm" disabled={page <= 1} onClick={() => setPage(page - 1)}>
                上一页
              </button>
              <span>
                第 {pagination.page} / {pagination.pageCount} 页
              </span>
              <button
                type="button"
                className="btn btn-sm"
                disabled={page >= pagination.pageCount}
                onClick={() => setPage(page + 1)}
              >
                下一页
              </button>
            </nav>
          )}
        </>
      )}

      <ConfirmDialog
        open={confirmOpen}
        title={closing ? "关闭作业" : "重新开放作业"}
        message={
          target
            ? closing
              ? `关闭「${target.title}」？\n关闭后学生不能再保存或提交，老师也不能再改分、写评语；已复核的仍可以发布。随时可以重新开放。`
              : `重新开放「${target.title}」？\n学生可以继续作答和提交（截止时间照旧生效），老师可以继续批改。`
            : undefined
        }
        confirmLabel={closing ? "关闭" : "重新开放"}
        pending={mutation.isPending}
        error={mutation.error ? describeAssignmentError(mutation.error) : null}
        onConfirm={confirm}
        onCancel={() => {
          if (!mutation.isPending) setConfirmOpen(false);
        }}
      />
    </div>
  );
}
