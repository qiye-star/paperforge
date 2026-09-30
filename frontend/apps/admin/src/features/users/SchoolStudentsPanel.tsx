/**
 * 「学生」页签：接口没有全校学生列表，所以先选班级、再看该班名册（`useClass`），列出账号状态。
 * 已关联账号的学生可以重置密码（POST /school/students/{id}/reset-password）；没有账号的学生不出现该按钮，
 * 只写「未开通账号」——先到「班级与学生」里为他关联账号。服务端仍可能返回 `student_has_no_account`（名册在别处刚被改过），
 * 此时提示「该学生还没有账号，先开通账号」并刷新名册。
 */
import { useMemo, useState } from "react";
import { KeyRound, Search } from "lucide-react";

import { ApiError, useClass, useClasses, useSchoolStudentResetPassword, type ClassStudent } from "@jianti/api-client";
import { DataTable, EmptyState, SegmentedControl, Select, type DataTableColumn, type SelectOption } from "@jianti/ui";

import { classMeta, filterClasses, filterRoster, linkedCount, EMPTY_CLASS_FILTERS, type AccountFilter } from "../classes/classesModel";
import { SchoolLoadError } from "../shared/SchoolLoadError";
import { ResetPasswordFlow, type ResetTarget } from "./ResetPasswordFlow";

const ACCOUNT_OPTIONS = [
  { value: "all" as const, label: "全部" },
  { value: "linked" as const, label: "已开通" },
  { value: "unlinked" as const, label: "未开通" },
];

export function SchoolStudentsPanel() {
  const classesQuery = useClasses(false);
  const [pickedId, setPickedId] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [account, setAccount] = useState<AccountFilter>("all");
  const [resetTarget, setResetTarget] = useState<ResetTarget | null>(null);
  const resetPassword = useSchoolStudentResetPassword();

  const classes = useMemo(() => filterClasses(classesQuery.data ?? [], EMPTY_CLASS_FILTERS), [classesQuery.data]);
  const currentId = pickedId && classes.some((item) => item.id === pickedId) ? pickedId : (classes[0]?.id ?? null);
  const current = classes.find((item) => item.id === currentId) ?? null;
  const detail = useClass(currentId);
  const students = detail.data && detail.data.id === currentId ? detail.data.students : null;
  const rows = useMemo(() => filterRoster(students ?? [], query, account), [students, query, account]);

  const options: SelectOption[] = classes.map((item) => ({ value: item.id, label: `${item.name}（${item.schoolYear}）` }));

  const columns: DataTableColumn<ClassStudent>[] = [
    {
      key: "student",
      header: "学生",
      render: (row) => (
        <span className="user-cell">
          <b>{row.name}</b>
          <small>
            学号 {row.studentNo}
            {row.seatNumber ? ` · 座号 ${row.seatNumber}` : ""}
          </small>
        </span>
      ),
    },
    {
      key: "account",
      header: "账号",
      render: (row) =>
        row.account ? (
          <span className="user-cell">
            <span className="pill green">已开通</span>
            <small>{row.account.displayName}</small>
          </span>
        ) : (
          <span className="user-cell">
            <span className="pill gray">未开通账号</span>
            <small>先在「班级与学生」里关联账号</small>
          </span>
        ),
    },
    {
      key: "actions",
      header: "操作",
      align: "end",
      nowrap: true,
      render: (row) =>
        row.account ? (
          <button type="button" className="btn btn-small" onClick={() => setResetTarget({ id: row.id, name: row.name, kind: "student" })}>
            <KeyRound size={13} aria-hidden="true" /> 重置密码
          </button>
        ) : null,
    },
  ];

  if (classesQuery.isError) {
    return <SchoolLoadError title="班级列表读取失败" onRetry={() => void classesQuery.refetch()} />;
  }
  if (!classesQuery.isPending && classes.length === 0) {
    return (
      <div className="users-panel" data-users-panel="students">
        <EmptyState title="本校还没有在教班级" description="先到「班级与学生」创建班级并导入名册，这里就能按班级查看学生账号。" />
      </div>
    );
  }

  return (
    <div className="users-panel" data-users-panel="students">
      <div className="users-filters" role="search">
        <Select
          variant="sm"
          ariaLabel="选择班级"
          value={currentId ?? ""}
          options={options}
          searchable="搜索班级"
          onChange={(value) => {
            setPickedId(value);
            setQuery("");
            setAccount("all");
          }}
        />
        <label className="users-search">
          <Search size={14} aria-hidden="true" />
          <input aria-label="搜索学生" placeholder="姓名或学号" value={query} onChange={(event) => setQuery(event.target.value)} />
        </label>
        <SegmentedControl
          id="school-students-account"
          ariaLabel="按账号状态筛选"
          value={account}
          onChange={setAccount}
          options={ACCOUNT_OPTIONS}
        />
        {current && detail.data ? (
          <small className="muted" data-roster-summary>
            {classMeta(current)} · 已开通 {linkedCount(detail.data)} / {detail.data.students.length}
          </small>
        ) : null}
      </div>

      {detail.isError ? (
        <SchoolLoadError title="班级名册读取失败" onRetry={() => void detail.refetch()} />
      ) : (
        <DataTable
          label="学生名册"
          columns={columns}
          rows={rows}
          rowKey={(row) => row.id}
          loading={classesQuery.isPending || detail.isPending || students === null}
          loadingLabel="正在读取名册…"
          minWidth="560px"
          empty={
            students && students.length > 0
              ? { title: "没有符合条件的学生", description: "换个关键词，或调整账号状态筛选。" }
              : { title: "这个班还没有学生", description: "到「班级与学生」里添加学生或导入名册。" }
          }
        />
      )}

      <ResetPasswordFlow
        target={resetTarget}
        run={resetPassword.mutateAsync}
        onCleared={resetPassword.reset}
        onClose={() => setResetTarget(null)}
        onFailed={(err) => {
          // 名册在别处刚被改过（账号被解除 / 学生被移出）：刷新名册，按钮自然消失。
          if (err instanceof ApiError && (err.code === "student_has_no_account" || err.code === "not_found")) void detail.refetch();
        }}
      />
    </div>
  );
}
