/**
 * 班级页的纯计算（docs/rebuild/13 Task 13）：学年默认值、年级选项、名单筛选、账号下拉的候选、表单回车提交。零 IO（只引 React 的类型）。
 */
import { educationStages, gradesByStage } from "@jianti/domain";
import type { KeyboardEvent } from "react";
import type { ClassDetail, ClassStudent, ClassSummary, StudentAccount } from "@jianti/api-client";

/** 8 月起算新学年（暑假里就开始排新学年的班）：2026-08 → 「2026-2027」，2026-03 → 「2025-2026」。 */
export function currentSchoolYear(now: Date): string {
  const year = now.getFullYear();
  const start = now.getMonth() >= 7 ? year : year - 1;
  return `${start}-${start + 1}`;
}

/** 学年下拉：上一学年、本学年、下一学年。 */
export function schoolYearOptions(now: Date): string[] {
  const [start] = currentSchoolYear(now).split("-").map(Number) as [number];
  return [start - 1, start, start + 1].map((year) => `${year}-${year + 1}`);
}

/** 年级下拉：按学段分组（小学 / 初中 / 高中）。 */
export function gradeOptions(): { value: string; label: string; group: string }[] {
  return educationStages.flatMap((stage) =>
    gradesByStage[stage.value].map((grade) => ({ value: grade, label: grade, group: stage.label })),
  );
}

export type ClassView = "active" | "archived";

export function classesInView(classes: readonly ClassSummary[], view: ClassView): ClassSummary[] {
  return classes.filter((item) => item.archived === (view === "archived"));
}

/** 左栏每个班的第二行：「七年级 · 数学 · 2026-2027 · 42 人」。 */
export function classMeta(item: Pick<ClassSummary, "grade" | "subject" | "schoolYear" | "studentCount">): string {
  return [item.grade, item.subject, item.schoolYear, `${item.studentCount} 人`].filter(Boolean).join(" · ");
}

export type AccountFilter = "all" | "linked" | "unlinked";

/** 名单筛选：学号 / 姓名子串（忽略大小写与首尾空白）+ 账号状态。按学号自然序排。 */
export function filterRoster(students: readonly ClassStudent[], query: string, account: AccountFilter): ClassStudent[] {
  const needle = query.trim().toLowerCase();
  return students
    .filter((student) => {
      if (account === "linked" && !student.account) return false;
      if (account === "unlinked" && student.account) return false;
      if (!needle) return true;
      return student.studentNo.toLowerCase().includes(needle) || student.name.toLowerCase().includes(needle);
    })
    .sort((a, b) => a.studentNo.localeCompare(b.studentNo, "zh-CN", { numeric: true }));
}

export function linkedCount(detail: Pick<ClassDetail, "students">): number {
  return detail.students.filter((student) => student.account).length;
}

/** 关联账号下拉只列**还没关联任何学生**的账号（`linkedStudentId` 为空）。 */
export function linkableAccounts(accounts: readonly StudentAccount[]): StudentAccount[] {
  return accounts
    .filter((account) => !account.linkedStudentId)
    .sort((a, b) => a.displayName.localeCompare(b.displayName, "zh-CN"));
}

/**
 * 对话框表单的回车提交：提交键在 `Dialog` 的页脚里、不在 `<form>` 内，隐式提交不会发生，这里在文本框上接住 Enter。
 * 只认 `<input>`——下拉（`Select` 的按钮）上的 Enter 是打开列表。输入法组字中的 Enter 不算。
 */
export function submitOnEnter(submit: () => void) {
  return (event: KeyboardEvent<HTMLFormElement>) => {
    if (event.key !== "Enter" || event.nativeEvent.isComposing) return;
    if (!(event.target instanceof HTMLInputElement)) return;
    event.preventDefault();
    submit();
  };
}
