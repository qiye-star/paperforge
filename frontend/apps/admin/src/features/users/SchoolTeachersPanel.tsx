/**
 * 「教师」页签（docs/rebuild/14 §3.1）：成员表（角色 / 状态 / 搜索过滤，任教班级）+ 待接受邀请（可撤销）。
 * 点教师名（或整行）打开详情抽屉，看任教关系；行内与抽屉里都能停用 / 启用 / 重置密码。
 * 停用只改成员状态，教师名下的题目、试卷、作业归属不变。邀请对话框由页面持有（头部按钮触发）。
 */
import { useState, type FormEvent, type MouseEvent } from "react";
import { KeyRound, Search } from "lucide-react";

import {
  ApiError,
  useDisableSchoolMember,
  useEnableSchoolMember,
  useRevokeSchoolInvitation,
  useSchoolInvitations,
  useSchoolMemberResetPassword,
  useSchoolMembers,
  type SchoolInvitation,
  type SchoolMember,
  type SchoolPeople,
} from "@jianti/api-client";
import { ConfirmDialog, DataTable, Pager, SegmentedControl, useToast, type DataTableColumn } from "@jianti/ui";

import { SchoolLoadError } from "../shared/SchoolLoadError";
import { ResetPasswordFlow, type ResetTarget } from "./ResetPasswordFlow";
import { describeSchoolMemberError } from "./schoolErrors";
import {
  EMPTY_SCHOOL_MEMBER_FILTERS,
  classChipLabel,
  invitationStatusLabel,
  schoolMemberStatusLabel,
  schoolMembersQuery,
  schoolRoleLabel,
  type SchoolMemberFilters,
  type SchoolRoleFilter,
  type SchoolStatusFilter,
} from "./schoolUsersModel";
import { TeacherSheet, canResetMemberPassword } from "./TeacherSheet";
import { formatDate } from "./usersModel";

type Tab = "members" | "invitations";

const TAB_OPTIONS = [
  { value: "members" as const, label: "教师名单" },
  { value: "invitations" as const, label: "待接受的邀请" },
];
const ROLE_OPTIONS = [
  { value: "" as const, label: "全部身份" },
  { value: "teacher" as const, label: "教师" },
  { value: "school_admin" as const, label: "管理员" },
];
const STATUS_OPTIONS = [
  { value: "" as const, label: "全部" },
  { value: "active" as const, label: "正常" },
  { value: "invited" as const, label: "待接受" },
  { value: "disabled" as const, label: "已停用" },
];

export interface SchoolTeachersPanelProps {
  people: SchoolPeople | undefined;
  peopleLoading: boolean;
}

/** 行内按钮的点击不能冒泡成「打开详情」。 */
function stop(event: MouseEvent) {
  event.stopPropagation();
}

export function SchoolTeachersPanel({ people, peopleLoading }: SchoolTeachersPanelProps) {
  const toast = useToast();
  const [tab, setTab] = useState<Tab>("members");
  const [filters, setFilters] = useState<SchoolMemberFilters>(EMPTY_SCHOOL_MEMBER_FILTERS);
  const [searchText, setSearchText] = useState("");
  const [page, setPage] = useState(1);
  const [invitePage, setInvitePage] = useState(1);
  const [disabling, setDisabling] = useState<SchoolMember | null>(null);
  const [revoking, setRevoking] = useState<SchoolInvitation | null>(null);
  const [opened, setOpened] = useState<SchoolMember | null>(null);
  const [resetTarget, setResetTarget] = useState<ResetTarget | null>(null);
  const [error, setError] = useState<string | null>(null);

  const members = useSchoolMembers(schoolMembersQuery(filters, page));
  const invitations = useSchoolInvitations({ status: "pending", page: invitePage, pageSize: 20 });
  const disable = useDisableSchoolMember();
  const enable = useEnableSchoolMember();
  const revoke = useRevokeSchoolInvitation();
  const resetPassword = useSchoolMemberResetPassword();
  const busy = disable.isPending || enable.isPending;

  function update(patch: Partial<SchoolMemberFilters>) {
    setFilters((current) => ({ ...current, ...patch }));
    setPage(1);
  }

  function submitSearch(event: FormEvent) {
    event.preventDefault();
    update({ q: searchText.trim() });
  }

  async function change(member: SchoolMember, mode: "disable" | "enable"): Promise<boolean> {
    setError(null);
    try {
      await (mode === "disable" ? disable : enable).mutateAsync(member.userId);
      toast({ kind: "done", text: `${mode === "disable" ? "已停用" : "已启用"}「${member.displayName}」` });
      setOpened((current) => (current?.userId === member.userId ? { ...current, status: mode === "disable" ? "disabled" : "active" } : current));
      return true;
    } catch (err) {
      setError(describeSchoolMemberError(err));
      return false;
    }
  }

  async function revokeInvitation(invitation: SchoolInvitation) {
    setError(null);
    try {
      await revoke.mutateAsync(invitation.id);
      toast({ kind: "done", text: `已撤销对 ${invitation.email} 的邀请` });
    } catch (err) {
      setError(describeSchoolMemberError(err));
    }
  }

  function startReset(member: SchoolMember) {
    setError(null);
    setResetTarget({ id: member.userId, name: member.displayName, kind: "teacher" });
  }

  const memberRows = members.data?.items ?? [];
  // 抽屉里显示的成员：优先取列表里的最新一行（停用 / 启用后状态同步），翻页后列表里没有就用打开时的快照。
  const openedLive = opened ? (memberRows.find((row) => row.userId === opened.userId) ?? opened) : null;

  const memberColumns: DataTableColumn<SchoolMember>[] = [
    {
      key: "member",
      header: "教师",
      render: (row) => (
        <span className="user-cell">
          <button type="button" className="user-open" data-open-teacher={row.userId} onClick={() => setOpened(row)}>
            {row.displayName}
          </button>
          <small>{row.email ?? "未填写邮箱"}</small>
        </span>
      ),
    },
    {
      key: "role",
      header: "身份",
      nowrap: true,
      render: (row) => <span className={`pill ${row.role === "school_admin" ? "dark" : "gray"}`}>{schoolRoleLabel(row.role)}</span>,
    },
    {
      key: "classes",
      header: "任教班级",
      render: (row) =>
        row.classes.length === 0 ? (
          <span className="muted">—</span>
        ) : (
          <ul className="member-classes">
            {row.classes.map((cls) => (
              <li key={cls.classId}>{classChipLabel(cls)}</li>
            ))}
          </ul>
        ),
    },
    {
      key: "status",
      header: "状态",
      nowrap: true,
      render: (row) => (
        <span className={`pill ${row.status === "disabled" ? "orange" : row.status === "invited" ? "gray" : "green"}`}>
          {schoolMemberStatusLabel(row.status)}
        </span>
      ),
    },
    {
      key: "actions",
      header: "操作",
      align: "end",
      nowrap: true,
      render: (row) => (
        <span className="row-actions" onClick={stop}>
          {canResetMemberPassword(row) ? (
            <button type="button" className="btn btn-small" disabled={busy} onClick={() => startReset(row)}>
              <KeyRound size={13} aria-hidden="true" /> 重置密码
            </button>
          ) : null}
          {row.status === "disabled" ? (
            <button type="button" className="btn btn-small" disabled={busy} onClick={() => void change(row, "enable")}>
              启用
            </button>
          ) : row.status === "active" ? (
            <button type="button" className="btn btn-small" disabled={busy} onClick={() => setDisabling(row)}>
              停用
            </button>
          ) : null}
        </span>
      ),
    },
  ];

  const invitationColumns: DataTableColumn<SchoolInvitation>[] = [
    { key: "email", header: "邮箱", render: (row) => <b>{row.email}</b> },
    { key: "role", header: "身份", nowrap: true, render: (row) => schoolRoleLabel(row.role) },
    {
      key: "status",
      header: "状态",
      nowrap: true,
      render: (row) => <span className="pill gray">{invitationStatusLabel(row.status)}</span>,
    },
    { key: "created", header: "发出时间", nowrap: true, render: (row) => formatDate(row.createdAt) },
    { key: "expires", header: "有效期至", nowrap: true, render: (row) => formatDate(row.expiresAt) },
    {
      key: "actions",
      header: "操作",
      align: "end",
      nowrap: true,
      render: (row) => (
        <button type="button" className="btn btn-small" disabled={revoke.isPending} onClick={() => setRevoking(row)}>
          撤销
        </button>
      ),
    },
  ];

  const memberPagination = members.data?.pagination;
  const inviteRows = invitations.data?.items ?? [];
  const invitePagination = invitations.data?.pagination;

  return (
    <div className="users-panel" data-users-panel="teachers">
      <div className="users-tabs">
        <SegmentedControl id="school-users-tab" ariaLabel="切换列表" value={tab} onChange={setTab} options={TAB_OPTIONS} size="sm" />
        <small className="muted">
          {tab === "invitations" && invitePagination
            ? `共 ${invitePagination.total} 条待接受`
            : memberPagination
              ? `本校共 ${memberPagination.total} 位成员`
              : ""}
        </small>
      </div>

      {error ? (
        <p className="users-banner" role="alert">
          {error}
        </p>
      ) : null}

      {tab === "members" ? (
        <>
          <div className="users-filters" role="search">
            <form className="users-search" onSubmit={submitSearch}>
              <Search size={14} aria-hidden="true" />
              <input aria-label="搜索教师" placeholder="姓名或邮箱" value={searchText} onChange={(event) => setSearchText(event.target.value)} />
              <button type="submit" className="btn btn-small">
                搜索
              </button>
            </form>
            <SegmentedControl
              id="school-users-role"
              ariaLabel="按身份筛选"
              value={filters.role}
              onChange={(value: SchoolRoleFilter) => update({ role: value })}
              options={ROLE_OPTIONS}
            />
            <SegmentedControl
              id="school-users-status"
              ariaLabel="按状态筛选"
              value={filters.status}
              onChange={(value: SchoolStatusFilter) => update({ status: value })}
              options={STATUS_OPTIONS}
            />
          </div>
          {members.isError ? (
            <SchoolLoadError title="成员列表读取失败" onRetry={() => void members.refetch()} />
          ) : (
            <>
              <DataTable
                label="成员列表"
                columns={memberColumns}
                rows={memberRows}
                rowKey={(row) => row.userId}
                loading={members.isPending}
                loadingLabel="正在读取成员…"
                stale={members.isPlaceholderData}
                minWidth="780px"
                onRowClick={setOpened}
                empty={{ title: "没有符合条件的成员", description: "调整筛选条件，或点右上角「邀请教师」。" }}
              />
              {memberPagination && memberPagination.pageCount > 1 ? (
                <Pager page={page} pageCount={memberPagination.pageCount} disabled={members.isPlaceholderData} onPageChange={setPage} label="成员分页" />
              ) : null}
            </>
          )}
        </>
      ) : invitations.isError ? (
        <SchoolLoadError title="邀请列表读取失败" onRetry={() => void invitations.refetch()} />
      ) : (
        <>
          <DataTable
            label="待接受的邀请"
            columns={invitationColumns}
            rows={inviteRows}
            rowKey={(row) => row.id}
            loading={invitations.isPending}
            loadingLabel="正在读取邀请…"
            stale={invitations.isPlaceholderData}
            minWidth="640px"
            empty={{ title: "没有待接受的邀请", description: "发出的邀请被接受、撤销或过期后不再出现在这里。" }}
          />
          {invitePagination && invitePagination.pageCount > 1 ? (
            <Pager page={invitePage} pageCount={invitePagination.pageCount} disabled={invitations.isPlaceholderData} onPageChange={setInvitePage} label="邀请分页" />
          ) : null}
        </>
      )}

      <TeacherSheet
        member={openedLive}
        people={people}
        peopleLoading={peopleLoading}
        onClose={() => setOpened(null)}
        onResetPassword={startReset}
        onDisable={setDisabling}
        onEnable={(member) => void change(member, "enable")}
        busy={busy}
      />

      <ResetPasswordFlow
        target={resetTarget}
        run={resetPassword.mutateAsync}
        onCleared={resetPassword.reset}
        onClose={() => setResetTarget(null)}
        onFailed={(err) => {
          if (err instanceof ApiError && (err.code === "not_found" || err.code === "user_not_resettable")) void members.refetch();
        }}
      />

      <ConfirmDialog
        open={disabling !== null}
        title="停用教师"
        message={
          disabling
            ? `停用「${disabling.displayName}」后，他的下一次请求就会被拒绝，无法继续使用。他名下的题目、试卷、作业归属不变，可以随时重新启用。`
            : undefined
        }
        confirmLabel="停用"
        pending={disable.isPending}
        onCancel={() => setDisabling(null)}
        onConfirm={() => {
          const member = disabling;
          if (!member) return;
          // 成功或失败都收起确认框；失败原因显示在页面上方的提示条。
          void change(member, "disable").then(() => setDisabling(null));
        }}
      />
      <ConfirmDialog
        open={revoking !== null}
        title="撤销邀请"
        message={revoking ? `撤销对 ${revoking.email} 的邀请后，对方将无法再用这条邀请加入本校。` : undefined}
        confirmLabel="撤销邀请"
        pending={revoke.isPending}
        onCancel={() => setRevoking(null)}
        onConfirm={() => {
          const invitation = revoking;
          if (!invitation) return;
          void revokeInvitation(invitation).then(() => setRevoking(null));
        }}
      />
    </div>
  );
}
