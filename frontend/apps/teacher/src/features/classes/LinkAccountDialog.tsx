/**
 * 关联学生账号对话框（docs/rebuild/13 Task 13）。下拉只列**还没关联任何学生**的本校学生账号
 * （`linkableAccounts`，`GET /classes/student-accounts` 的 `linkedStudentId` 为空）。学生账号由学校管理员创建
 * （Casdoor 学生账号创建属 14 阶段），这里只做关联。纯展示 + 回调。
 */
import { useEffect, useId, useState } from "react";

import { Dialog, Select } from "@jianti/ui";
import type { ClassStudent, StudentAccount } from "@jianti/api-client";

import { linkableAccounts } from "./classesModel";

export interface LinkAccountDialogProps {
  student: ClassStudent | null;
  accounts: readonly StudentAccount[] | undefined;
  accountsLoading?: boolean;
  accountsError?: string | null;
  pending?: boolean;
  error?: string | null;
  onSubmit: (userId: string) => void;
  onClose: () => void;
}

export function LinkAccountDialog({
  student, accounts, accountsLoading = false, accountsError = null, pending = false, error = null, onSubmit, onClose,
}: LinkAccountDialogProps) {
  const labelId = useId();
  const [userId, setUserId] = useState<string | null>(null);

  useEffect(() => {
    if (student) setUserId(null);
  }, [student]);

  const options = linkableAccounts(accounts ?? []).map((account) => ({
    value: account.userId,
    label: account.displayName,
    sub: account.email ?? undefined,
  }));
  const empty = !accountsLoading && !accountsError && options.length === 0;

  return (
    <Dialog
      open={student !== null}
      onClose={() => {
        if (!pending) onClose();
      }}
      title="关联学生账号"
      description={student ? `给「${student.name}」（学号 ${student.studentNo}）关联一个登录账号，关联后学生登录就能看到本班的作业。` : undefined}
      size="sm"
      className="class-form-dialog"
      dismissible={!pending}
      footer={
        <>
          <button type="button" className="btn" disabled={pending} onClick={onClose}>
            取消
          </button>
          <button
            type="button"
            className="btn btn-primary"
            disabled={pending || !userId}
            data-link-account-submit
            onClick={() => {
              if (userId) onSubmit(userId);
            }}
          >
            {pending ? "关联中…" : "关联"}
          </button>
        </>
      }
    >
      <div className="class-form">
        <div className="class-field">
          <span id={labelId}>学生账号</span>
          <Select
            variant="field"
            labelledBy={labelId}
            ariaLabel="学生账号"
            value={userId}
            options={options}
            placeholder={accountsLoading ? "正在加载账号…" : "选择一个未关联的账号"}
            disabled={accountsLoading || options.length === 0}
            searchable={options.length >= 8 ? "搜索姓名或邮箱" : undefined}
            onChange={setUserId}
          />
        </div>
        {empty ? <p className="field-hint">本校没有未关联的学生账号。学生账号由学校管理员创建。</p> : null}
        {accountsError ? (
          <p className="field-error" role="alert">
            {accountsError}
          </p>
        ) : null}
        {error ? (
          <p className="field-error" role="alert">
            {error}
          </p>
        ) : null}
      </div>
    </Dialog>
  );
}
