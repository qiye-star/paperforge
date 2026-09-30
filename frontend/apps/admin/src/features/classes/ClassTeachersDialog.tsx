/**
 * 任教教师对话框（校管，`PUT /school/classes/{id}/teachers`）：班主任（可不设）+ 任课教师若干行（教师 + 主讲 / 协助）。
 * 候选来自 `GET /school/members`（只列已启用的教师）；本地先校验「每行已选人 / 不重复 / 至少一位主讲」，
 * 服务端的 `class_teachers_invalid` 再按错误码翻成可读提示（带 `extra.userIds` 时点名不可用的成员）。
 * 纯展示 + 回调：提交与 pending / error 由上层驱动。
 */
import { useEffect, useMemo, useState } from "react";
import { Plus, X } from "lucide-react";

import type { ClassTeacherCandidate } from "@jianti/api-client";
import { Dialog, Select } from "@jianti/ui";

import { describeTeacherDraftProblem } from "./classErrors";
import {
  draftFromCurrent,
  draftToRequest,
  newTeacherRow,
  TEACHER_ROLE_LABEL,
  validateTeacherDraft,
  type CurrentTeaching,
  type TeacherDraft,
  type TeacherRole,
} from "./classesModel";

export interface ClassTeachersDialogProps {
  open: boolean;
  className: string;
  members: readonly ClassTeacherCandidate[] | undefined;
  membersLoading?: boolean;
  membersError?: string | null;
  current: CurrentTeaching;
  pending?: boolean;
  /** 服务端返回的错误文案（本地校验错误另有）。 */
  error?: string | null;
  onSubmit: (body: ReturnType<typeof draftToRequest>) => void;
  onClose: () => void;
}

const ROLE_OPTIONS = (Object.keys(TEACHER_ROLE_LABEL) as TeacherRole[]).map((role) => ({
  value: role,
  label: TEACHER_ROLE_LABEL[role],
}));

export function ClassTeachersDialog({
  open, className, members, membersLoading = false, membersError = null, current,
  pending = false, error = null, onSubmit, onClose,
}: ClassTeachersDialogProps) {
  const [draft, setDraft] = useState<TeacherDraft>(() => draftFromCurrent(current));
  const [localError, setLocalError] = useState<string | null>(null);

  // 每次打开都按当前任教情况回填（`current` 在打开期间刷新不覆盖正在编辑的内容）。
  useEffect(() => {
    if (open) {
      setDraft(draftFromCurrent(current));
      setLocalError(null);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  const nameOf = useMemo(() => {
    const map = new Map((members ?? []).map((member) => [member.userId, member.displayName]));
    return (userId: string) => map.get(userId) ?? "该教师";
  }, [members]);

  // 已启用的教师 + 已经选在草稿里的人（即使已停用，也要能显示出名字，让校管看到并替换）。
  const options = useMemo(() => {
    const selected = new Set([draft.headTeacherId, ...draft.rows.map((row) => row.userId)].filter(Boolean) as string[]);
    return (members ?? [])
      .filter((member) => member.status === "active" || selected.has(member.userId))
      .map((member) => ({
        value: member.userId,
        label: member.status === "active" ? member.displayName : `${member.displayName}（已停用）`,
        sub: member.email ?? undefined,
      }));
  }, [members, draft.headTeacherId, draft.rows]);

  const empty = !membersLoading && !membersError && (members ?? []).every((member) => member.status !== "active");

  function submit() {
    if (pending) return;
    const problem = validateTeacherDraft(draft);
    if (problem) {
      setLocalError(describeTeacherDraftProblem(problem, nameOf));
      return;
    }
    setLocalError(null);
    onSubmit(draftToRequest(draft));
  }

  function patchRow(key: string, patch: Partial<{ userId: string | null; role: TeacherRole }>) {
    setLocalError(null);
    setDraft((value) => ({ ...value, rows: value.rows.map((row) => (row.key === key ? { ...row, ...patch } : row)) }));
  }

  const shownError = localError ?? error;

  return (
    <Dialog
      open={open}
      onClose={() => {
        if (!pending) onClose();
      }}
      title="设置任教教师"
      description={`「${className}」的班主任与任课教师。任课教师至少要有一位主讲，同一位教师只能选一次。`}
      size="md"
      className="class-form-dialog class-teachers-dialog"
      dismissible={!pending}
      footer={
        <>
          <button type="button" className="btn" disabled={pending} onClick={onClose}>
            取消
          </button>
          <button
            type="button"
            className="btn btn-primary"
            disabled={pending || membersLoading || Boolean(membersError)}
            data-class-teachers-submit
            onClick={submit}
          >
            {pending ? "保存中…" : "保存"}
          </button>
        </>
      }
    >
      <div className="class-form">
        {membersError ? (
          <p className="field-error" role="alert">
            {membersError}
          </p>
        ) : null}
        {empty ? <p className="field-hint">本校还没有可用的教师，请先在「用户管理」里邀请教师。</p> : null}

        <div className="class-field">
          <span>班主任（可不设）</span>
          <div className="teacher-pick-row">
            <Select
              variant="field"
              ariaLabel="班主任"
              value={draft.headTeacherId}
              options={options}
              placeholder={membersLoading ? "正在加载教师…" : "未设置"}
              disabled={membersLoading || options.length === 0}
              searchable={options.length >= 8 ? "搜索姓名或邮箱" : undefined}
              onChange={(userId) => {
                setLocalError(null);
                setDraft((value) => ({ ...value, headTeacherId: userId }));
              }}
            />
            {draft.headTeacherId ? (
              <button
                type="button"
                className="roster-link"
                onClick={() => setDraft((value) => ({ ...value, headTeacherId: null }))}
              >
                清除
              </button>
            ) : null}
          </div>
        </div>

        <div className="class-field">
          <span>任课教师</span>
          <ul className="teacher-rows">
            {draft.rows.map((row, index) => (
              <li key={row.key} className="teacher-pick-row" data-teacher-row>
                <Select
                  variant="field"
                  ariaLabel={`任课教师 ${index + 1}`}
                  value={row.userId}
                  options={options}
                  placeholder={membersLoading ? "正在加载教师…" : "选择教师"}
                  disabled={membersLoading || options.length === 0}
                  searchable={options.length >= 8 ? "搜索姓名或邮箱" : undefined}
                  onChange={(userId) => patchRow(row.key, { userId })}
                />
                <Select<TeacherRole>
                  variant="field"
                  ariaLabel={`任课教师 ${index + 1} 的角色`}
                  value={row.role}
                  options={ROLE_OPTIONS}
                  onChange={(role) => patchRow(row.key, { role })}
                />
                <button
                  type="button"
                  className="icon-btn"
                  aria-label={`移除任课教师 ${index + 1}`}
                  disabled={draft.rows.length <= 1}
                  onClick={() => {
                    setLocalError(null);
                    setDraft((value) => ({ ...value, rows: value.rows.filter((item) => item.key !== row.key) }));
                  }}
                >
                  <X size={14} aria-hidden="true" />
                </button>
              </li>
            ))}
          </ul>
          <div>
            <button
              type="button"
              className="btn btn-small"
              data-add-teacher-row
              onClick={() => setDraft((value) => ({ ...value, rows: [...value.rows, newTeacherRow()] }))}
            >
              <Plus size={14} aria-hidden="true" /> 添加任课教师
            </button>
          </div>
        </div>

        {shownError ? (
          <p className="field-error" role="alert" data-class-teachers-error>
            {shownError}
          </p>
        ) : null}
      </div>
    </Dialog>
  );
}
