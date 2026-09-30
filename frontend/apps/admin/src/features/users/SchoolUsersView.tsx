/**
 * 校管视角的「教师管理」（docs/rebuild/14 §3.1）：成员表（角色 / 状态 / 搜索过滤，任教班级）+ 邀请教师 + 待接受邀请（可撤销）。
 * 停用只改成员状态，教师名下的题目、试卷、作业归属不变。与运营视角（`PlatformUsersView`）互不共享数据钩子（接口是 `/school/*`）。
 */
import { useState, type FormEvent } from "react";
import { Search, UserPlus, Users } from "lucide-react";

import {
  useCreateSchoolInvitation,
  useDisableSchoolMember,
  useEnableSchoolMember,
  useRevokeSchoolInvitation,
  useSchoolInvitations,
  useSchoolMembers,
  type SchoolInvitation,
  type SchoolMember,
} from "@jianti/api-client";
import { ConfirmDialog, DataTable, PageHeader, Pager, SegmentedControl, useToast, type DataTableColumn } from "@jianti/ui";

import { InviteTeacherDialog } from "./InviteTeacherDialog";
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
import { formatDate } from "./usersModel";
import "./users.css";
import "./school-users.css";

type Tab = "members" | "invitations";

const TAB_OPTIONS = [
  { value: "members" as const, label: "教师" },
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

export function SchoolUsersView() {
  const toast = useToast();
  const [tab, setTab] = useState<Tab>("members");
  const [filters, setFilters] = useState<SchoolMemberFilters>(EMPTY_SCHOOL_MEMBER_FILTERS);
  const [searchText, setSearchText] = useState("");
  const [page, setPage] = useState(1);
  const [invitePage, setInvitePage] = useState(1);
  const [inviteOpen, setInviteOpen] = useState(false);
  const [disabling, setDisabling] = useState<SchoolMember | null>(null);
  const [revoking, setRevoking] = useState<SchoolInvitation | null>(null);
  const [error, setError] = useState<string | null>(null);

  const members = useSchoolMembers(schoolMembersQuery(filters, page));
  const invitations = useSchoolInvitations({ status: "pending", page: invitePage, pageSize: 20 });
  const create = useCreateSchoolInvitation();
  const disable = useDisableSchoolMember();
  const enable = useEnableSchoolMember();
  const revoke = useRevokeSchoolInvitation();

  // 回执里有一次性初始密码：对话框一关就把 mutation 清掉，不让它留在 mutation 缓存里（observer 挂在整页上，
  // `gcTime: 0` 要等卸载才生效）。
  const resetCreate = create.reset;
  function closeInvite() {
    setInviteOpen(false);
    resetCreate();
  }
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

  const memberColumns: DataTableColumn<SchoolMember>[] = [
    {
      key: "member",
      header: "教师",
      render: (row) => (
        <span className="user-cell">
          <b>{row.displayName}</b>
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
      render: (row) =>
        row.status === "disabled" ? (
          <button type="button" className="btn btn-small" disabled={busy} onClick={() => void change(row, "enable")}>
            启用
          </button>
        ) : row.status === "active" ? (
          <button type="button" className="btn btn-small" disabled={busy} onClick={() => setDisabling(row)}>
            停用
          </button>
        ) : null,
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

  const memberRows = members.data?.items ?? [];
  const memberPagination = members.data?.pagination;
  const inviteRows = invitations.data?.items ?? [];
  const invitePagination = invitations.data?.pagination;

  return (
    <div className="users-page" data-users-audience="school">
      <PageHeader
        title="用户管理（教师）"
        icon={<Users size={20} aria-hidden="true" />}
        summary={memberPagination ? `本校共 ${memberPagination.total} 位成员` : undefined}
        actions={
          <button type="button" className="btn btn-primary" onClick={() => setInviteOpen(true)}>
            <UserPlus size={14} aria-hidden="true" /> 邀请教师
          </button>
        }
      />

      <div className="users-tabs">
        <SegmentedControl id="school-users-tab" ariaLabel="切换列表" value={tab} onChange={setTab} options={TAB_OPTIONS} />
        {tab === "invitations" && invitePagination ? <small className="muted">共 {invitePagination.total} 条待接受</small> : null}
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
            <div className="users-banner" role="alert">
              <span>成员列表读取失败，请检查网络后重试。</span>
              <button type="button" className="btn btn-small" onClick={() => void members.refetch()}>
                重试
              </button>
            </div>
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
                minWidth="720px"
                empty={{ title: "没有符合条件的成员", description: "调整筛选条件，或点右上角「邀请教师」。" }}
              />
              {memberPagination && memberPagination.pageCount > 1 ? (
                <Pager page={page} pageCount={memberPagination.pageCount} disabled={members.isPlaceholderData} onPageChange={setPage} label="成员分页" />
              ) : null}
            </>
          )}
        </>
      ) : invitations.isError ? (
        <div className="users-banner" role="alert">
          <span>邀请列表读取失败，请检查网络后重试。</span>
          <button type="button" className="btn btn-small" onClick={() => void invitations.refetch()}>
            重试
          </button>
        </div>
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

      <InviteTeacherDialog open={inviteOpen} onClose={closeInvite} create={create.mutateAsync} />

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
