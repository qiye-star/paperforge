/**
 * 班级页右栏：一个班的学生名单（docs/rebuild/13 Task 13，画板 J-Classes 的名单卡片）。
 *
 * - 名单只来自 `useClass(id)`；写操作（加学生、关联 / 解除账号、移出、归档）成功后由 hook 失效 `["classes"]` 前缀重取，
 *   这里不做本地列表修补。
 * - 移出班级、解除关联、归档都先经 `useConfirm()`（09c §8.2：lint 已禁原生 confirm）。
 * - 错误留在出错的位置（对话框里、或名单上方的 `role="alert"` 行内提示），成功只发 Toast（09c §4.9）。
 * - 已归档的班级只读：隐藏「添加学生」、关联 / 解除、移出（整列「操作」），只留「恢复为在教」，名单上方一句说明。
 * - 画板里的「导入名单」（CSV 属 14 阶段）、「近 5 次得分率」列（没有接口）、勾选列（没有批量操作）都不做，不放死按钮。
 */
import { useMemo, useState } from "react";
import { Search } from "lucide-react";

import {
  useAddClassStudent,
  useClass,
  useLinkStudentAccount,
  useRemoveClassStudent,
  useStudentAccounts,
  useUpdateClass,
  type ClassStudent,
  type ClassSummary,
} from "@jianti/api-client";
import { EmptyState, Select, SkeletonRows, useConfirm, useToast } from "@jianti/ui";

import { AddStudentDialog } from "./AddStudentDialog";
import {
  describeAddStudentError,
  describeLinkAccountError,
  describeLoadError,
  describeRemoveStudentError,
  describeUpdateClassError,
} from "./classErrors";
import { classMeta, filterRoster, linkedCount, type AccountFilter } from "./classesModel";
import { LinkAccountDialog } from "./LinkAccountDialog";

const ACCOUNT_FILTERS: { value: AccountFilter; label: string }[] = [
  { value: "all", label: "全部" },
  { value: "linked", label: "已关联" },
  { value: "unlinked", label: "未关联" },
];

export interface RosterPanelProps {
  summary: ClassSummary;
  /** 归档 / 取消归档成功后：页面切到对应视图。 */
  onArchivedChange: (archived: boolean) => void;
}

export function RosterPanel({ summary, onArchivedChange }: RosterPanelProps) {
  const classId = summary.id;
  // 已归档的班级只读：只留「恢复为在教」（控制者裁定）。
  const readOnly = summary.archived;
  const detailQuery = useClass(classId);
  const accountsQuery = useStudentAccounts();
  const addStudent = useAddClassStudent();
  const linkAccount = useLinkStudentAccount();
  const removeStudent = useRemoveClassStudent();
  const updateClass = useUpdateClass();
  const confirm = useConfirm();
  const toast = useToast();

  const [query, setQuery] = useState("");
  const [accountFilter, setAccountFilter] = useState<AccountFilter>("all");
  const [addOpen, setAddOpen] = useState(false);
  const [addError, setAddError] = useState<string | null>(null);
  const [linkTarget, setLinkTarget] = useState<ClassStudent | null>(null);
  const [linkError, setLinkError] = useState<string | null>(null);
  const [rowError, setRowError] = useState<string | null>(null);
  const [busyStudentId, setBusyStudentId] = useState<string | null>(null);

  const detail = detailQuery.data;
  const students = useMemo(() => detail?.students ?? [], [detail]);
  const visible = useMemo(() => filterRoster(students, query, accountFilter), [students, query, accountFilter]);

  function submitAdd(body: Parameters<typeof addStudent.mutate>[0]["body"]) {
    setAddError(null);
    addStudent.mutate(
      { classId, body },
      {
        onSuccess: (student) => {
          setAddOpen(false);
          toast({ kind: "done", text: `已把 ${student.name} 加入 ${summary.name}` });
        },
        onError: (err) => setAddError(describeAddStudentError(err)),
      },
    );
  }

  function submitLink(userId: string) {
    if (!linkTarget) return;
    const target = linkTarget;
    setLinkError(null);
    linkAccount.mutate(
      { classId, studentId: target.id, body: { userId } },
      {
        onSuccess: (student) => {
          setLinkTarget(null);
          toast({ kind: "done", text: `已给 ${student.name} 关联账号` });
        },
        onError: (err) => setLinkError(describeLinkAccountError(err)),
      },
    );
  }

  async function unlink(student: ClassStudent) {
    setRowError(null);
    const ok = await confirm({
      title: "解除账号关联",
      message: `解除后「${student.account?.displayName ?? ""}」这个账号登录时看不到 ${student.name} 的作业，学生档案和作业记录保留。`,
      confirmLabel: "解除关联",
    });
    if (!ok) return;
    setBusyStudentId(student.id);
    linkAccount.mutate(
      { classId, studentId: student.id, body: { userId: null } },
      {
        onSuccess: () => toast({ kind: "done", text: `已解除 ${student.name} 的账号关联` }),
        onError: (err) => setRowError(describeLinkAccountError(err)),
        onSettled: () => setBusyStudentId(null),
      },
    );
  }

  async function remove(student: ClassStudent) {
    setRowError(null);
    const ok = await confirm({
      title: "移出班级",
      message: `把 ${student.name}（学号 ${student.studentNo}）移出「${summary.name}」？\n学生档案和已有的作业记录会保留，之后可以按学号重新加回来。`,
      confirmLabel: "移出班级",
      tone: "danger",
    });
    if (!ok) return;
    setBusyStudentId(student.id);
    removeStudent.mutate(
      { classId, studentId: student.id },
      {
        onSuccess: () => toast({ kind: "done", text: `已把 ${student.name} 移出 ${summary.name}` }),
        onError: (err) => setRowError(describeRemoveStudentError(err)),
        onSettled: () => setBusyStudentId(null),
      },
    );
  }

  async function toggleArchived() {
    setRowError(null);
    const archiving = !summary.archived;
    if (archiving) {
      const ok = await confirm({
        title: "归档班级",
        message: `归档后「${summary.name}」不再出现在在教列表里，名单和作业记录都保留，随时可以恢复。`,
        confirmLabel: "归档",
      });
      if (!ok) return;
    }
    updateClass.mutate(
      { classId, patch: { archived: archiving } },
      {
        onSuccess: () => {
          toast({ kind: "done", text: archiving ? `已归档 ${summary.name}` : `已把 ${summary.name} 恢复为在教` });
          onArchivedChange(archiving);
        },
        onError: (err) => setRowError(describeUpdateClassError(err)),
      },
    );
  }

  return (
    <section className="card roster-panel" aria-label="学生名单" data-roster-class={classId}>
      <header className="roster-head">
        <div className="roster-title">
          <h2 title={summary.name}>{summary.name}</h2>
          <span className="muted">
            {detail ? `${students.length} 名学生 · 已关联账号 ${linkedCount(detail)}` : classMeta(summary)}
          </span>
        </div>
        <div className="roster-actions">
          <button type="button" className="btn btn-sm" disabled={updateClass.isPending} onClick={() => void toggleArchived()} data-archive-toggle>
            {summary.archived ? "恢复为在教" : "归档班级"}
          </button>
          {readOnly ? null : (
            <button
              type="button"
              className="btn btn-sm btn-primary"
              onClick={() => {
                setAddError(null);
                setAddOpen(true);
              }}
            >
              添加学生
            </button>
          )}
        </div>
      </header>

      <div className="roster-toolbar">
        <label className="roster-search">
          <Search size={14} aria-hidden="true" />
          <input
            aria-label="搜索学生"
            placeholder="搜索姓名或学号"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
          />
        </label>
        <Select<AccountFilter>
          variant="pill"
          label="账号"
          ariaLabel="账号状态"
          value={accountFilter}
          options={ACCOUNT_FILTERS}
          neutralValue="all"
          onChange={setAccountFilter}
        />
      </div>

      {readOnly ? (
        <p className="roster-readonly" data-roster-readonly>
          已归档的班级只读，恢复后才能改名单
        </p>
      ) : null}

      {rowError ? (
        <p className="roster-error" role="alert">
          {rowError}
        </p>
      ) : null}

      {detailQuery.isPending ? (
        <SkeletonRows rows={6} variant="doc" label="正在加载名单…" />
      ) : detailQuery.isError ? (
        <div className="roster-status" role="alert">
          <p>{describeLoadError(detailQuery.error)}</p>
          <button type="button" className="btn btn-small" onClick={() => void detailQuery.refetch()}>
            重试
          </button>
        </div>
      ) : students.length === 0 ? (
        <EmptyState
          className="roster-empty"
          title="这个班还没有学生"
          description={readOnly ? undefined : "点「添加学生」按学号把学生加进名单。"}
        />
      ) : visible.length === 0 ? (
        <EmptyState className="roster-empty" title="没有符合条件的学生" description="换个关键词，或把账号状态改回「全部」。" />
      ) : (
        <div className="roster-scroll">
          <table className="roster-table">
            <thead>
              <tr>
                <th scope="col">学号</th>
                <th scope="col">姓名</th>
                <th scope="col">座号</th>
                <th scope="col">账号</th>
                {readOnly ? null : <th scope="col" className="roster-ops-head">操作</th>}
              </tr>
            </thead>
            <tbody>
              {visible.map((student) => {
                const busy = busyStudentId === student.id;
                return (
                  <tr key={student.id} data-student-id={student.id}>
                    <td className="roster-no">{student.studentNo}</td>
                    <td className="roster-name" title={student.name}>{student.name}</td>
                    <td className="roster-seat">{student.seatNumber ?? "—"}</td>
                    <td>
                      {student.account ? (
                        <span className="account-state linked" data-account-state="linked" title={student.account.displayName}>
                          {student.account.displayName}
                        </span>
                      ) : (
                        <span className="account-state" data-account-state="unlinked">未关联</span>
                      )}
                    </td>
                    {readOnly ? null : (
                    <td className="roster-ops">
                      <div className="roster-ops-inner">
                      {student.account ? (
                        <button type="button" className="roster-link" disabled={busy} onClick={() => void unlink(student)} data-unlink-account>
                          解除关联
                        </button>
                      ) : (
                        <button
                          type="button"
                          className="roster-link"
                          disabled={busy}
                          data-link-account
                          onClick={() => {
                            setLinkError(null);
                            setLinkTarget(student);
                          }}
                        >
                          关联账号
                        </button>
                      )}
                      <button type="button" className="roster-link" disabled={busy} onClick={() => void remove(student)} data-remove-student>
                        移出班级
                      </button>
                      </div>
                    </td>
                    )}
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}

      <AddStudentDialog
        open={addOpen}
        classLabel={summary.name}
        pending={addStudent.isPending}
        error={addError}
        onSubmit={submitAdd}
        onClose={() => setAddOpen(false)}
      />
      <LinkAccountDialog
        student={linkTarget}
        accounts={accountsQuery.data}
        accountsLoading={accountsQuery.isPending}
        accountsError={accountsQuery.isError ? describeLoadError(accountsQuery.error) : null}
        pending={linkAccount.isPending && linkTarget !== null}
        error={linkError}
        onSubmit={submitLink}
        onClose={() => setLinkTarget(null)}
      />
    </section>
  );
}
