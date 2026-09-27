/**
 * 「我的教学画像」编辑弹窗（docs/rebuild/11 §1.2、Task 13 brief，裁定 R-PAR8）。
 *
 * 纯展示 + 回调：`onSave` 只把表单草稿交给页面，成功后关闭弹窗、失效查询、弹出「教学画像已保存，
 * 后续识题会自动使用对应地区与教材标签」提示都是页面（12 阶段 `BankPage`）的职责——这里不知道
 * 保存是否成功，只知道 `pending`/`error` 两个由页面驱动的展示状态。
 *
 * 对话框骨架照 `settings/shared/ConfirmDialog.tsx`：`.delete-dialog-backdrop` 遮罩 + `role="dialog"`
 * + Esc 关闭 + 点遮罩关闭（忙碌时都不响应）。表单内容复用旧 `components/QuestionBank.tsx` 内联
 * 展开的「教学画像」表单一节的 class（`teacher-profile-card`/`teacher-profile-form`/
 * `profile-grade-picker`/`profile-save`），旧版是行内展开、这里改成弹窗，样式原样够用。
 *
 * 年级勾选只列出**当前学段**的年级（`gradesByStage[stage]`）；草稿的 `grades` 整体从 `profile.grades`
 * 初始化，其他学段已经存过的年级不在这里展示，但勾选时只增删当前学段那几个字符串、不会动到它们，
 * 保存时随整个数组一起提交——这正是「其他学段已存的年级保留提交」。
 */
import { useEffect, useId, useState } from "react";
import { Check, LoaderCircle, X } from "lucide-react";

import { chinaRegions, gradesByStage, textbookEditions, type EducationStage } from "@jianti/domain";
import type { components } from "@jianti/api-client";

type BankProfileOut = components["schemas"]["BankProfileOut"];

export interface TeacherProfileDraft {
  region: string;
  textbook: string;
  grades: string[];
}

export interface TeacherProfileDialogProps {
  profile: BankProfileOut;
  subject: string;
  stage: EducationStage;
  open: boolean;
  pending?: boolean;
  error?: string | null;
  onSave: (profile: TeacherProfileDraft) => void;
  onClose: () => void;
}

function draftFromProfile(profile: BankProfileOut): TeacherProfileDraft {
  return { region: profile.region, textbook: profile.textbook, grades: profile.grades };
}

export function TeacherProfileDialog({
  profile,
  subject,
  stage,
  open,
  pending = false,
  error = null,
  onSave,
  onClose,
}: TeacherProfileDialogProps) {
  const titleId = useId();
  const [draft, setDraft] = useState<TeacherProfileDraft>(() => draftFromProfile(profile));

  // 每次打开都用最新的 profile 重置草稿——避免上次编辑到一半取消后留下的脏状态。
  useEffect(() => {
    if (open) setDraft(draftFromProfile(profile));
  }, [open, profile]);

  useEffect(() => {
    if (!open) return;
    function onKeyDown(event: KeyboardEvent) {
      if (event.key === "Escape" && !pending) onClose();
    }
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, pending, onClose]);

  if (!open) return null;

  const baseTextbookOptions = textbookEditions(subject, stage);
  const textbookOptions = baseTextbookOptions.includes(draft.textbook)
    ? baseTextbookOptions
    : [draft.textbook, ...baseTextbookOptions];
  const currentGrades = gradesByStage[stage];

  function toggleGrade(grade: string) {
    setDraft((value) => ({
      ...value,
      grades: value.grades.includes(grade) ? value.grades.filter((item) => item !== grade) : [...value.grades, grade],
    }));
  }

  return (
    <div
      className="delete-dialog-backdrop"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget && !pending) onClose();
      }}
    >
      <div className="card teacher-profile-card editing" role="dialog" aria-modal="true" aria-labelledby={titleId}>
        <button className="dialog-close" type="button" aria-label="关闭" disabled={pending} onClick={onClose}>
          <X size={16} />
        </button>
        <h2 id={titleId}>我的教学画像</h2>
        <div className="teacher-profile-form">
          <label>
            <span>地区</span>
            <select value={draft.region} onChange={(event) => setDraft((value) => ({ ...value, region: event.target.value }))}>
              {chinaRegions.map((region) => (
                <option key={region}>{region}</option>
              ))}
            </select>
          </label>
          <label>
            <span>教材版本</span>
            <select
              value={draft.textbook}
              onChange={(event) => setDraft((value) => ({ ...value, textbook: event.target.value }))}
            >
              {textbookOptions.map((edition) => (
                <option key={edition}>{edition}</option>
              ))}
            </select>
          </label>
          <div className="profile-grade-picker">
            <span>当前任教年级</span>
            <div>
              {currentGrades.map((grade) => {
                const checked = draft.grades.includes(grade);
                return (
                  <button type="button" key={grade} className={checked ? "active" : ""} onClick={() => toggleGrade(grade)}>
                    {checked && <Check size={10} />}
                    {grade}
                  </button>
                );
              })}
            </div>
          </div>
          {error && (
            <p className="form-error" role="alert">
              {error}
            </p>
          )}
          <button
            type="button"
            className="btn btn-primary profile-save"
            disabled={pending}
            onClick={() => onSave({ region: draft.region, textbook: draft.textbook, grades: draft.grades })}
          >
            {pending && <LoaderCircle className="spin" size={12} />}
            {pending ? "保存中…" : "保存画像"}
          </button>
        </div>
      </div>
    </div>
  );
}
