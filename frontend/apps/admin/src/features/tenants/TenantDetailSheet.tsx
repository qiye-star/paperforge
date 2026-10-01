/**
 * 租户详情抽屉：规模 KPI（用户 / 题目 / 试卷 / 本月成本，未定价不写 0）、人员与班级关系图、成员列表（含重置密码）、
 * 最近操作（Stepper），以及页脚里的停用 / 启用 / 删除 / 恢复。
 * 停用 / 删除等写操作与确认对话框由页面持有（`TenantsPage`）；这里只取只读数据（人员关系、最近审计），重置密码流程自带。
 */
import { useMemo, useState } from "react";
import { Link } from "react-router";

import { usePlatformAuditLogs, usePlatformTenantPeople, type PeopleMember, type PlatformTenant } from "@jianti/api-client";
import {
  DataTable,
  EmptyState,
  RelationGraph,
  SegmentedControl,
  Sheet,
  SkeletonRows,
  Stepper,
  type DataTableColumn,
} from "@jianti/ui";

import { PlatformResetPasswordFlow, type ResetPasswordTarget } from "../users/PlatformResetPasswordFlow";
import {
  buildPeopleGraph,
  filterMembers,
  MEMBER_ROLE_LABEL,
  MEMBER_STATUS_VIEW,
  peopleSummary,
  type MemberRoleFilter,
} from "./peopleGraph";
import { canRestore, formatDate, formatMonthCost, kindLabel, recentOperationSteps, restoreDaysLeft, statusView } from "./tenantsModel";

export interface TenantDetailSheetProps {
  tenant: PlatformTenant | null;
  onClose: () => void;
  busy?: boolean;
  error?: string | null;
  onDisable: (tenant: PlatformTenant) => void;
  onEnable: (tenant: PlatformTenant) => void;
  onDelete: (tenant: PlatformTenant) => void;
  onRestore: (tenant: PlatformTenant) => void;
  /** 在「学校 / 个人」模式之间切换（确认框与请求由页面持有）。 */
  onChangeKind: (tenant: PlatformTenant, kind: TenantKind) => void;
  now?: Date;
}

export type TenantKind = "school" | "personal";

const KIND_OPTIONS = [
  { value: "school" as const, label: "学校模式" },
  { value: "personal" as const, label: "个人模式" },
];

const ROLE_FILTERS = [
  { value: "" as const, label: "全部" },
  { value: "school_admin" as const, label: "管理员" },
  { value: "teacher" as const, label: "教师" },
  { value: "student" as const, label: "学生" },
];

/** 成员表最多渲染的行数；更多的请按角色筛选。 */
const MEMBER_ROWS_CAP = 100;
const RECENT_OPERATIONS = 5;

function Kpi({ label, value, unpriced = false }: { label: string; value: string | number; unpriced?: boolean }) {
  return (
    <div className="tenant-stat" data-kpi={label}>
      <span>{label}</span>
      <b className={unpriced ? "is-unpriced" : undefined}>{value}</b>
    </div>
  );
}

function PeopleSection({ tenantId, onReset }: { tenantId: string; onReset: (target: ResetPasswordTarget) => void }) {
  const query = usePlatformTenantPeople(tenantId);
  const [role, setRole] = useState<MemberRoleFilter>("");
  const people = query.data;
  const graph = useMemo(() => (people ? buildPeopleGraph(people) : null), [people]);
  const members = useMemo(() => (people ? filterMembers(people.members, role) : []), [people, role]);

  const columns: DataTableColumn<PeopleMember>[] = [
    {
      key: "member",
      header: "成员",
      render: (row) => (
        <span className="tenant-member">
          <b>{row.displayName}</b>
          <small>{row.email ?? "未填写邮箱"}</small>
        </span>
      ),
    },
    { key: "role", header: "角色", nowrap: true, render: (row) => <span className="pill gray">{MEMBER_ROLE_LABEL[row.role]}</span> },
    {
      key: "status",
      header: "状态",
      nowrap: true,
      render: (row) => {
        const view = MEMBER_STATUS_VIEW[row.status];
        return <span className={`pill ${view.tone}`}>{view.label}</span>;
      },
    },
    {
      key: "actions",
      header: "操作",
      align: "end",
      nowrap: true,
      render: (row) => (
        <button
          type="button"
          className="btn btn-small"
          data-reset-member={row.userId}
          aria-label={`重置「${row.displayName}」的密码`}
          onClick={() => onReset({ id: row.userId, displayName: row.displayName })}
        >
          重置密码
        </button>
      ),
    },
  ];

  if (query.isError) {
    return (
      <div className="tenant-inline-error" role="alert">
        <span>人员信息读取失败，请稍后重试。</span>
        <button type="button" className="btn btn-small" onClick={() => void query.refetch()}>
          重试
        </button>
      </div>
    );
  }
  if (query.isPending || !people || !graph) return <SkeletonRows rows={4} variant="doc" label="正在读取人员与班级…" />;

  return (
    <>
      <section className="tenant-section" aria-label="人员与班级关系" data-people-section>
        <h3>人员与班级关系</h3>
        <p className="tenant-section-sub" data-people-summary>
          {peopleSummary(people)}
        </p>
        {graph.empty ? (
          <EmptyState title="这个租户还没有班级" description="学校管理员建班并导入名册后，教师、班级与学生的关系会显示在这里。" />
        ) : (
          <RelationGraph columns={graph.columns} edges={graph.edges} aria-label="教师、班级与学生的关系图" />
        )}
        {people.truncated ? <p className="tenant-note">人员较多，只显示了每种角色的前 500 位。</p> : null}
      </section>

      <section className="tenant-section" aria-label="成员" data-members-section>
        <div className="tenant-section-head">
          <h3>成员</h3>
          <SegmentedControl id="tenant-member-role" ariaLabel="按角色筛选成员" value={role} onChange={setRole} options={ROLE_FILTERS} />
        </div>
        <DataTable
          label="租户成员"
          columns={columns}
          rows={members.slice(0, MEMBER_ROWS_CAP)}
          rowKey={(row) => row.userId}
          minWidth="440px"
          empty={{ title: "没有符合条件的成员" }}
        />
        {members.length > MEMBER_ROWS_CAP ? (
          <p className="tenant-section-sub">还有 {members.length - MEMBER_ROWS_CAP} 位，请按角色筛选后查看。</p>
        ) : null}
      </section>
    </>
  );
}

function RecentOperations({ tenantId }: { tenantId: string }) {
  const query = usePlatformAuditLogs({ tenantId, page: 1, pageSize: RECENT_OPERATIONS });
  const steps = useMemo(() => recentOperationSteps((query.data?.items ?? []).slice(0, RECENT_OPERATIONS)), [query.data]);
  return (
    <section className="tenant-section" aria-label="最近操作" data-recent-section>
      <div className="tenant-section-head">
        <h3>最近操作</h3>
        <Link className="tenant-section-link" to="/audit">
          查看全部
        </Link>
      </div>
      {query.isError ? (
        <p className="muted">最近操作读取失败。</p>
      ) : query.isPending ? (
        <SkeletonRows rows={2} variant="doc" label="正在读取最近操作…" />
      ) : steps.length === 0 ? (
        <p className="muted">还没有操作记录。</p>
      ) : (
        <Stepper steps={steps} aria-label="最近操作" />
      )}
    </section>
  );
}

export function TenantDetailSheet({ tenant, onClose, busy = false, error = null, onDisable, onEnable, onDelete, onRestore, onChangeKind, now }: TenantDetailSheetProps) {
  const [resetTarget, setResetTarget] = useState<ResetPasswordTarget | null>(null);
  const view = tenant ? statusView(tenant) : null;
  const deleted = Boolean(tenant?.deletedAt);
  const left = tenant ? restoreDaysLeft(tenant.deletedAt, now) : null;

  return (
    <>
      <Sheet
        open={tenant !== null}
        onClose={onClose}
        width={680}
        minWidth={420}
        maxWidth={980}
        storageKey="admin.tenantSheetWidth"
        title={tenant?.name ?? "租户详情"}
        className="tenant-sheet"
        footer={
          tenant ? (
            <div className="tenant-detail-actions">
              <Link className="btn" to={`/quotas?tenantId=${encodeURIComponent(tenant.id)}`}>
                查看配额
              </Link>
              {deleted ? (
                <button type="button" className="btn btn-primary" disabled={busy || !canRestore(tenant, now)} onClick={() => onRestore(tenant)}>
                  恢复租户
                </button>
              ) : (
                <>
                  {tenant.status === "disabled" ? (
                    <button type="button" className="btn" disabled={busy} onClick={() => onEnable(tenant)}>
                      启用
                    </button>
                  ) : (
                    <button type="button" className="btn" disabled={busy} onClick={() => onDisable(tenant)}>
                      停用
                    </button>
                  )}
                  <button type="button" className="btn btn-danger-soft" disabled={busy} onClick={() => onDelete(tenant)}>
                    删除…
                  </button>
                </>
              )}
            </div>
          ) : undefined
        }
      >
        {tenant && view ? (
          <div className="tenant-detail">
            <div className="tenant-detail-head">
              <span className="muted">{kindLabel(tenant.kind)}</span>
              <span className={`pill ${view.tone}`}>{view.label}</span>
              <span className="muted">创建于 {formatDate(tenant.createdAt)}</span>
            </div>

            <div className="tenant-stats" aria-label="规模">
              <Kpi label="用户" value={tenant.userCount} />
              <Kpi label="题目" value={tenant.questionCount} />
              <Kpi label="试卷" value={tenant.paperCount} />
              <Kpi label="本月成本" value={formatMonthCost(tenant.monthUsageCostCny)} unpriced={tenant.monthUsageCostCny === null} />
            </div>

            {deleted ? (
              <p className="tenant-note">
                {canRestore(tenant, now)
                  ? `已删除，还可以恢复 ${left} 天；之后数据会被永久清理。`
                  : "已超过 90 天恢复期，无法恢复；数据随时可能被清理。"}
              </p>
            ) : tenant.status === "disabled" ? (
              <p className="tenant-note">已停用：该租户的全部用户无法登录，数据保留。</p>
            ) : null}

            {error ? (
              <p className="error" role="alert">
                {error}
              </p>
            ) : null}

            {deleted ? null : (
              <section className="tenant-section" aria-label="运营模式" data-kind-section>
                <div className="tenant-section-head">
                  <h3>运营模式</h3>
                  <SegmentedControl
                    id="tenant-kind"
                    ariaLabel="学校或个人模式"
                    role="radiogroup"
                    value={tenant.kind === "personal" ? "personal" : "school"}
                    onChange={(value: TenantKind) => {
                      if (!busy && value !== tenant.kind) onChangeKind(tenant, value);
                    }}
                    options={KIND_OPTIONS}
                  />
                </div>
                <p className="tenant-section-sub" data-kind-hint>
                  {tenant.kind === "personal"
                    ? "个人模式：教师端只有题库与组卷，没有班级、作业与批改入口，适合单个教师使用。"
                    : "学校模式：教师端有班级、作业与批改，学校管理员可以邀请教师、导入学生名册。"}
                  切换不会删除任何数据，只改变入口的显示。
                </p>
              </section>
            )}

            <PeopleSection key={tenant.id} tenantId={tenant.id} onReset={setResetTarget} />
            <RecentOperations key={`${tenant.id}-ops`} tenantId={tenant.id} />
          </div>
        ) : null}
      </Sheet>
      <PlatformResetPasswordFlow target={resetTarget} onClose={() => setResetTarget(null)} />
    </>
  );
}
