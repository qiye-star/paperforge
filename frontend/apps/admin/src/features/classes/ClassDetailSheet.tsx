/**
 * 班级详情抽屉（校管）：班级信息与操作（编辑 / 归档 / 导入名册 / 添加学生）、任教教师面板、名册表。
 * 名册只来自 `useClass(id)`；写操作成功后由 hook 失效 `["classes"]` 前缀重取，这里不做本地修补。
 * 已归档的班级只读：名册 / 任教都不改，只留「编辑」以外的「恢复为在教」。
 */
import { useMemo, useState } from "react";
import { FileUp, KeyRound, Mail } from "lucide-react";

import {
  ApiError,
  useAddClassStudent,
  useClass,
  useLinkStudentAccount,
  useRemoveClassStudent,
  useReplaceClassTeachers,
  useSchoolStudentResetPassword,
  useSchoolTeacherOptions,
  useSetStudentEmail,
  useStudentAccounts,
  useUpdateClass,
  type ClassStudent,
  type ClassSummary,
} from "@jianti/api-client";
import { DataTable, EmptyState, Select, Sheet, SkeletonRows, useConfirm, useToast, type DataTableColumn } from "@jianti/ui";

import { QueryErrorBar } from "../../components/QueryErrorBar";
import { SearchBox } from "../../components/SearchBox";
import { ResetPasswordFlow, type ResetTarget } from "../users/ResetPasswordFlow";
import { ClassFormDialog } from "./ClassFormDialog";
import { ClassTeachersDialog } from "./ClassTeachersDialog";
import {
  describeAddStudentError,
  describeClassError,
  describeLinkAccountError,
  describeLoadError,
  describeRemoveStudentError,
  describeStudentEmailError,
  describeTeachersError,
} from "./classErrors";
import { classMeta, currentTeaching, filterRoster, linkedCount, TEACHER_ROLE_LABEL, type AccountFilter } from "./classesModel";
import { RosterImportDialog } from "./RosterImportDialog";
import { StudentEmailDialog } from "./StudentEmailDialog";
import { AddStudentDialog, LinkAccountDialog } from "./StudentDialogs";

const ACCOUNT_FILTERS: { value: AccountFilter; label: string }[] = [
  { value: "all", label: "全部" },
  { value: "linked", label: "已关联" },
  { value: "unlinked", label: "未关联" },
];

export interface ClassDetailSheetProps {
  /** 列表里选中的班级（摘要）；null = 抽屉关闭。 */
  summary: ClassSummary | null;
  onClose: () => void;
}

export function ClassDetailSheet({ summary, onClose }: ClassDetailSheetProps) {
  return (
    <Sheet
      open={summary !== null}
      onClose={onClose}
      width={780}
      minWidth={520}
      title={summary?.name ?? "班级详情"}
      className="class-sheet"
    >
      {summary ? <ClassDetailBody key={summary.id} summary={summary} /> : null}
    </Sheet>
  );
}

function ClassDetailBody({ summary }: { summary: ClassSummary }) {
  const classId = summary.id;
  const readOnly = summary.archived;
  const detailQuery = useClass(classId);
  const membersQuery = useSchoolTeacherOptions();
  const accountsQuery = useStudentAccounts();
  const addStudent = useAddClassStudent();
  const linkAccount = useLinkStudentAccount();
  const resetPassword = useSchoolStudentResetPassword();
  const setEmail = useSetStudentEmail();
  const removeStudent = useRemoveClassStudent();
  const updateClass = useUpdateClass();
  const replaceTeachers = useReplaceClassTeachers();
  const confirm = useConfirm();
  const toast = useToast();

  const [query, setQuery] = useState("");
  const [accountFilter, setAccountFilter] = useState<AccountFilter>("all");
  const [rowError, setRowError] = useState<string | null>(null);
  const [busyStudentId, setBusyStudentId] = useState<string | null>(null);
  const [addOpen, setAddOpen] = useState(false);
  const [resetTarget, setResetTarget] = useState<ResetTarget | null>(null);
  const [emailTarget, setEmailTarget] = useState<ClassStudent | null>(null);
  const [linkTarget, setLinkTarget] = useState<ClassStudent | null>(null);
  const [linkError, setLinkError] = useState<string | null>(null);
  const [importOpen, setImportOpen] = useState(false);
  const [editOpen, setEditOpen] = useState(false);
  const [editError, setEditError] = useState<string | null>(null);
  const [teachersOpen, setTeachersOpen] = useState(false);
  const [teachersError, setTeachersError] = useState<string | null>(null);

  const detail = detailQuery.data;
  // 抽屉里显示的基本信息以最新详情为准（编辑 / 归档之后列表摘要要等重取才变）。
  const live: ClassSummary = detail ?? summary;
  const students = useMemo(() => detail?.students ?? [], [detail]);
  const visible = useMemo(() => filterRoster(students, query, accountFilter), [students, query, accountFilter]);
  const members = membersQuery.data;
  const teaching = useMemo(() => currentTeaching(members ?? [], classId), [members, classId]);
  const nameOf = useMemo(() => {
    const map = new Map((members ?? []).map((member) => [member.userId, member.displayName]));
    return (userId: string) => map.get(userId) ?? "该教师";
  }, [members]);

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
      message: `把 ${student.name}（学号 ${student.studentNo}）移出「${live.name}」？\n学生档案和已有的作业记录会保留，之后可以按学号重新加回来。`,
      confirmLabel: "移出班级",
      tone: "danger",
    });
    if (!ok) return;
    setBusyStudentId(student.id);
    removeStudent.mutate(
      { classId, studentId: student.id },
      {
        onSuccess: () => toast({ kind: "done", text: `已把 ${student.name} 移出 ${live.name}` }),
        onError: (err) => setRowError(describeRemoveStudentError(err)),
        onSettled: () => setBusyStudentId(null),
      },
    );
  }

  async function toggleArchived() {
    setRowError(null);
    const archiving = !live.archived;
    if (archiving) {
      const ok = await confirm({
        title: "归档班级",
        message: `归档后「${live.name}」不再出现在默认列表里，名册和作业记录都保留，随时可以恢复。`,
        confirmLabel: "归档",
      });
      if (!ok) return;
    }
    updateClass.mutate(
      { classId, patch: { archived: archiving } },
      {
        onSuccess: () => toast({ kind: "done", text: archiving ? `已归档 ${live.name}` : `已把 ${live.name} 恢复为在教` }),
        onError: (err) => setRowError(describeClassError(err)),
      },
    );
  }

  function submitEdit(patch: Parameters<typeof updateClass.mutate>[0]["patch"]) {
    setEditError(null);
    updateClass.mutate(
      { classId, patch },
      {
        onSuccess: () => {
          setEditOpen(false);
          toast({ kind: "done", text: "班级信息已更新" });
        },
        onError: (err) => setEditError(describeClassError(err)),
      },
    );
  }

  function submitTeachers(body: Parameters<typeof replaceTeachers.mutate>[0]["body"]) {
    setTeachersError(null);
    replaceTeachers.mutate(
      { classId, body },
      {
        onSuccess: () => {
          setTeachersOpen(false);
          toast({ kind: "done", text: "任教教师已更新" });
        },
        onError: (err) => setTeachersError(describeTeachersError(err, nameOf)),
      },
    );
  }

  const rosterColumns: ReadonlyArray<DataTableColumn<ClassStudent>> = [
    {
      key: "studentNo",
      header: "学号",
      nowrap: true,
      render: (student) => (
        <span className="roster-no" data-student-id={student.id}>
          {student.studentNo}
        </span>
      ),
    },
    { key: "name", header: "姓名", render: (student) => <span className="roster-name" title={student.name}>{student.name}</span> },
    { key: "seat", header: "座号", nowrap: true, render: (student) => <span className="roster-seat">{student.seatNumber ?? "—"}</span> },
    {
      key: "account",
      header: "账号",
      render: (student) =>
        student.account ? (
          <span className="account-cell">
            <span className="account-state linked" data-account-state="linked" title={student.account.displayName}>
              {student.account.displayName}
            </span>
            <small className={student.account.email ? "account-email" : "account-email is-empty"} data-account-email>
              {student.account.email ?? "未绑定邮箱"}
            </small>
          </span>
        ) : (
          <span className="account-state" data-account-state="unlinked">未关联</span>
        ),
    },
    ...(readOnly
      ? []
      : [
          {
            key: "ops",
            header: "操作",
            align: "end",
            nowrap: true,
            render: (student: ClassStudent) => {
              const busy = busyStudentId === student.id;
              return (
                <div className="roster-ops-inner">
                  {student.account ? (
                    <>
                      <button
                        type="button"
                        className="roster-link"
                        disabled={busy}
                        data-reset-student-password
                        aria-label={`重置 ${student.name} 的密码`}
                        onClick={() => setResetTarget({ id: student.id, name: student.name, kind: "student" })}
                      >
                        <KeyRound size={12} aria-hidden="true" /> 重置密码
                      </button>
                      <button
                        type="button"
                        className="roster-link"
                        disabled={busy}
                        data-bind-email
                        aria-label={`${student.account.email ? "修改" : "绑定"} ${student.name} 的邮箱`}
                        onClick={() => setEmailTarget(student)}
                      >
                        <Mail size={12} aria-hidden="true" /> {student.account.email ? "改邮箱" : "绑定邮箱"}
                      </button>
                      <button type="button" className="roster-link" disabled={busy} onClick={() => void unlink(student)} data-unlink-account>
                        解除关联
                      </button>
                    </>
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
              );
            },
          } satisfies DataTableColumn<ClassStudent>,
        ]),
  ];

  const headName = teaching.headTeacherId ? nameOf(teaching.headTeacherId) : null;

  return (
    <div className="class-detail" data-class-id={classId}>
      <div className="class-detail-head">
        <div>
          <p className="muted class-detail-meta">
            {classMeta({ ...live, studentCount: detail ? students.length : live.studentCount })}
            {live.archived ? <span className="pill">已归档</span> : null}
          </p>
        </div>
        <div className="class-detail-actions">
          <button type="button" className="btn btn-small" disabled={readOnly} onClick={() => { setEditError(null); setEditOpen(true); }} data-class-edit>
            编辑
          </button>
          <button type="button" className="btn btn-small" disabled={updateClass.isPending} onClick={() => void toggleArchived()} data-archive-toggle>
            {live.archived ? "恢复为在教" : "归档班级"}
          </button>
        </div>
      </div>

      <section className="card class-teachers-panel" aria-label="任教教师" data-class-teachers>
        <header className="class-panel-head">
          <h3>任教教师</h3>
          <button
            type="button"
            className="btn btn-small"
            disabled={readOnly || membersQuery.isPending}
            data-class-teachers-edit
            onClick={() => {
              setTeachersError(null);
              setTeachersOpen(true);
            }}
          >
            设置任教教师
          </button>
        </header>
        {membersQuery.isPending ? (
          <SkeletonRows rows={2} variant="doc" label="正在加载任教教师…" />
        ) : membersQuery.isError ? (
          <QueryErrorBar error={membersQuery.error} what="任教教师" message={describeLoadError(membersQuery.error)} onRetry={() => void membersQuery.refetch()} />
        ) : (
          <dl className="class-teachers-list">
            <div>
              <dt>班主任</dt>
              <dd data-head-teacher>{headName ?? <span className="muted">未设置</span>}</dd>
            </div>
            <div>
              <dt>任课教师</dt>
              <dd>
                {teaching.teachers.length === 0 ? (
                  <span className="muted">尚未设置</span>
                ) : (
                  <ul className="class-teacher-chips">
                    {teaching.teachers.map((teacher) => (
                      <li key={teacher.userId} className="class-teacher-chip">
                        {teacher.displayName}
                        <small>{TEACHER_ROLE_LABEL[teacher.role]}{teacher.status === "disabled" ? " · 已停用" : ""}</small>
                      </li>
                    ))}
                  </ul>
                )}
              </dd>
            </div>
          </dl>
        )}
      </section>

      <section className="card roster-panel" aria-label="学生名册" data-roster-class={classId}>
        <header className="class-panel-head">
          <h3>
            学生名册
            <span className="muted">
              {detail ? `${students.length} 名学生 · 已关联账号 ${linkedCount(detail)}` : ""}
            </span>
          </h3>
          {readOnly ? null : (
            <div className="roster-actions">
              <button type="button" className="btn btn-small" data-roster-import-open onClick={() => setImportOpen(true)}>
                <FileUp size={14} aria-hidden="true" /> 导入名册
              </button>
              <button type="button" className="btn btn-small btn-primary" onClick={() => setAddOpen(true)} data-add-student-open>
                添加学生
              </button>
            </div>
          )}
        </header>

        <div className="roster-toolbar">
          <SearchBox ariaLabel="搜索学生" placeholder="搜索姓名或学号" value={query} onChange={setQuery} />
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

        {readOnly ? <p className="roster-readonly">已归档的班级只读，恢复后才能改名册和任教教师</p> : null}
        {rowError ? <p className="roster-error" role="alert">{rowError}</p> : null}

        {detailQuery.isPending ? (
          <SkeletonRows rows={6} variant="doc" label="正在加载名册…" />
        ) : detailQuery.isError ? (
          <QueryErrorBar error={detailQuery.error} what="名册" message={describeLoadError(detailQuery.error)} onRetry={() => void detailQuery.refetch()} />
        ) : students.length === 0 ? (
          <EmptyState
            className="roster-empty"
            title="这个班还没有学生"
            description={readOnly ? undefined : "点「导入名册」上传 CSV，或「添加学生」手工添加。"}
          />
        ) : visible.length === 0 ? (
          <EmptyState className="roster-empty" title="没有符合条件的学生" description="换个关键词，或把账号状态改回「全部」。" />
        ) : (
          <DataTable label="学生名册" columns={rosterColumns} rows={visible} rowKey={(student) => student.id} minWidth="520px" />
        )}
      </section>

      <AddStudentDialog
        open={addOpen}
        classLabel={live.name}
        create={(body) => addStudent.mutateAsync({ classId, body })}
        describeError={describeAddStudentError}
        onCreated={(student) =>
          toast({ kind: "done", text: `已把 ${student.name} 加入 ${live.name}${student.initialPassword ? "，登录账号已开通" : ""}` })
        }
        onClose={() => setAddOpen(false)}
      />
      <ResetPasswordFlow
        target={resetTarget}
        run={resetPassword.mutateAsync}
        onCleared={resetPassword.reset}
        onClose={() => setResetTarget(null)}
        onFailed={(err) => {
          // 名册在别处刚被改过（账号被解除 / 学生被移出）：刷新名册，按钮自然消失。
          if (err instanceof ApiError && (err.code === "student_has_no_account" || err.code === "not_found")) void detailQuery.refetch();
        }}
      />
      <StudentEmailDialog
        student={emailTarget}
        save={(studentId, email) => setEmail.mutateAsync({ studentId, email })}
        describeError={describeStudentEmailError}
        onSaved={(student, email) =>
          toast({ kind: "done", text: email ? `已给 ${student.name} 绑定邮箱` : `已解除 ${student.name} 的邮箱绑定` })
        }
        onClose={() => setEmailTarget(null)}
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
      <ClassFormDialog
        open={editOpen}
        editing={live}
        pending={updateClass.isPending}
        error={editError}
        onCreate={() => undefined}
        onUpdate={submitEdit}
        onClose={() => setEditOpen(false)}
      />
      <ClassTeachersDialog
        open={teachersOpen}
        className={live.name}
        members={members}
        membersLoading={membersQuery.isPending}
        membersError={membersQuery.isError ? describeLoadError(membersQuery.error) : null}
        current={teaching}
        pending={replaceTeachers.isPending}
        error={teachersError}
        onSubmit={submitTeachers}
        onClose={() => setTeachersOpen(false)}
      />
      <RosterImportDialog open={importOpen} classId={classId} className={live.name} onClose={() => setImportOpen(false)} />
    </div>
  );
}
