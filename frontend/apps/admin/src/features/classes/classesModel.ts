/**
 * 校管班级页的纯计算：学年 / 年级选项、列表筛选、名册筛选、账号候选、任教教师的回填与校验、名册预览的文案与汇总。零 IO。
 * （教师端 `apps/teacher/src/features/classes/classesModel.ts` 的同名工具因「apps 之间不得互相 import」在此各自一份。）
 */
import { educationStages, gradesByStage } from "@jianti/domain";
import type { KeyboardEvent } from "react";
import type {
  ClassDetail,
  ClassStudent,
  ClassSummary,
  ClassTeacherCandidate,
  ClassTeacherIn,
  RosterRowError,
  RosterRowPreview,
  StudentAccount,
} from "@jianti/api-client";

/** 8 月起算新学年：2026-08 → 「2026-2027」，2026-03 → 「2025-2026」。 */
export function currentSchoolYear(now: Date): string {
  const year = now.getFullYear();
  const start = now.getMonth() >= 7 ? year : year - 1;
  return `${start}-${start + 1}`;
}

export function schoolYearOptions(now: Date): string[] {
  const [start] = currentSchoolYear(now).split("-").map(Number) as [number];
  return [start - 1, start, start + 1].map((year) => `${year}-${year + 1}`);
}

export function gradeOptions(): { value: string; label: string; group: string }[] {
  return educationStages.flatMap((stage) =>
    gradesByStage[stage.value].map((grade) => ({ value: grade, label: grade, group: stage.label })),
  );
}

export function classMeta(item: Pick<ClassSummary, "grade" | "subject" | "schoolYear" | "studentCount">): string {
  return [item.grade, item.subject, item.schoolYear, `${item.studentCount} 人`].filter(Boolean).join(" · ");
}

export interface ClassFilters {
  schoolYear: string;
  grade: string;
  q: string;
}
export const EMPTY_CLASS_FILTERS: ClassFilters = { schoolYear: "", grade: "", q: "" };

/** 学年 / 年级 / 名称子串筛选（空串 = 不限），按学年倒序、名称自然序。 */
export function filterClasses(classes: readonly ClassSummary[], filters: ClassFilters): ClassSummary[] {
  const needle = filters.q.trim().toLowerCase();
  return classes
    .filter((item) => !filters.schoolYear || item.schoolYear === filters.schoolYear)
    .filter((item) => !filters.grade || item.grade === filters.grade)
    .filter((item) => !needle || item.name.toLowerCase().includes(needle))
    .sort((a, b) => b.schoolYear.localeCompare(a.schoolYear) || a.name.localeCompare(b.name, "zh-CN", { numeric: true }));
}

/** 列表里实际出现过的学年 / 年级，做筛选下拉的候选。 */
export function distinctValues(classes: readonly ClassSummary[], key: "schoolYear" | "grade"): string[] {
  return [...new Set(classes.map((item) => item[key]))].sort((a, b) =>
    key === "schoolYear" ? b.localeCompare(a) : a.localeCompare(b, "zh-CN", { numeric: true }),
  );
}

export type AccountFilter = "all" | "linked" | "unlinked";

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

export function linkableAccounts(accounts: readonly StudentAccount[]): StudentAccount[] {
  return accounts
    .filter((account) => !account.linkedStudentId)
    .sort((a, b) => a.displayName.localeCompare(b.displayName, "zh-CN"));
}

/** 对话框表单的回车提交（提交键在 Dialog 页脚，不在 `<form>` 内）。只认 `<input>`，输入法组字中的 Enter 不算。 */
export function submitOnEnter(submit: () => void) {
  return (event: KeyboardEvent<HTMLFormElement>) => {
    if (event.key !== "Enter" || event.nativeEvent.isComposing) return;
    if (!(event.target instanceof HTMLInputElement)) return;
    event.preventDefault();
    submit();
  };
}

// ---- 任教教师 ----------------------------------------------------------------------------------

export type TeacherRole = ClassTeacherIn["role"];
export const TEACHER_ROLE_LABEL: Record<TeacherRole, string> = { lead: "主讲", assistant: "协助" };

export interface TeacherDraftRow {
  /** 稳定的行 key（增删行时 Select 不串值）。 */
  key: string;
  userId: string | null;
  role: TeacherRole;
}
export interface TeacherDraft {
  headTeacherId: string | null;
  rows: TeacherDraftRow[];
}

export interface CurrentTeaching {
  headTeacherId: string | null;
  teachers: { userId: string; displayName: string; role: TeacherRole; status: ClassTeacherCandidate["status"] }[];
}

/** 从成员列表的 `classes[]` 反推某个班当前的班主任与任教教师。 */
export function currentTeaching(members: readonly ClassTeacherCandidate[], classId: string): CurrentTeaching {
  let headTeacherId: string | null = null;
  const teachers: CurrentTeaching["teachers"] = [];
  for (const member of members) {
    const link = member.classes.find((item) => item.classId === classId);
    if (!link) continue;
    if (link.isHead) headTeacherId = member.userId;
    teachers.push({ userId: member.userId, displayName: member.displayName, role: link.role, status: member.status });
  }
  teachers.sort((a, b) =>
    a.role === b.role ? a.displayName.localeCompare(b.displayName, "zh-CN") : a.role === "lead" ? -1 : 1,
  );
  return { headTeacherId, teachers };
}

let rowSeq = 0;
export function newTeacherRow(userId: string | null = null, role: TeacherRole = "assistant"): TeacherDraftRow {
  rowSeq += 1;
  return { key: `row-${rowSeq}`, userId, role };
}

export function draftFromCurrent(current: CurrentTeaching): TeacherDraft {
  const rows = current.teachers.map((teacher) => newTeacherRow(teacher.userId, teacher.role));
  return { headTeacherId: current.headTeacherId, rows: rows.length ? rows : [newTeacherRow(null, "lead")] };
}

export type TeacherDraftProblem =
  | { code: "incomplete_row" }
  | { code: "duplicate_teacher"; userId: string }
  | { code: "no_lead" };

/** 提交前的本地校验，规则与服务端一致（重复 / 至少一位 lead）；服务端仍是最终裁判。返回第一个问题。 */
export function validateTeacherDraft(draft: TeacherDraft): TeacherDraftProblem | null {
  if (draft.rows.some((row) => !row.userId)) return { code: "incomplete_row" };
  const seen = new Set<string>();
  for (const row of draft.rows) {
    if (seen.has(row.userId!)) return { code: "duplicate_teacher", userId: row.userId! };
    seen.add(row.userId!);
  }
  if (!draft.rows.some((row) => row.role === "lead")) return { code: "no_lead" };
  return null;
}

export function draftToRequest(draft: TeacherDraft): { headTeacherId: string | null; teachers: ClassTeacherIn[] } {
  return {
    headTeacherId: draft.headTeacherId,
    teachers: draft.rows.map((row) => ({ userId: row.userId!, role: row.role })),
  };
}

// ---- 名册导入 ----------------------------------------------------------------------------------

export const ROSTER_FIELD_LABEL: Record<string, string> = {
  studentNo: "学号",
  name: "姓名",
  seatNumber: "座号",
  file: "文件",
};

export function rosterFieldLabel(field: string): string {
  return ROSTER_FIELD_LABEL[field] ?? field;
}

export const ROSTER_ACTION_LABEL: Record<RosterRowPreview["action"], string> = {
  create: "新增",
  join: "加入本班",
  update: "更新",
  unchanged: "无变化",
};

/** 错误汇总：总数、涉及的行数（行号 0 = 文件级错误不计入行）。 */
export function summarizeRosterErrors(errors: readonly RosterRowError[]): { total: number; rows: number } {
  const lines = new Set(errors.filter((error) => error.line > 0).map((error) => error.line));
  return { total: errors.length, rows: lines.size };
}

const SKIP_REASON: Record<string, string> = {
  already_linked: "已有登录账号，未重复创建",
};
const FAIL_REASON: Record<string, string> = {
  casdoor_failed: "账号服务创建失败，这一行没有写入",
  casdoor_user_exists: "账号服务里已有同名用户名，需要平台运营清理后再导入",
};

export function describeSkipReason(reason: string): string {
  return SKIP_REASON[reason] ?? `已跳过（${reason}）`;
}
export function describeFailReason(reason: string): string {
  return FAIL_REASON[reason] ?? `失败（${reason}）`;
}

/** 服务端 `extra.errors`（roster_invalid 时）转成行错误数组，丢掉形状不对的项。 */
export function rosterErrorsFromExtra(extra: Record<string, unknown>): RosterRowError[] {
  const raw = extra.errors;
  if (!Array.isArray(raw)) return [];
  const out: RosterRowError[] = [];
  for (const item of raw) {
    if (typeof item !== "object" || item === null) continue;
    const record = item as Record<string, unknown>;
    if (typeof record.line !== "number" || typeof record.message !== "string") continue;
    out.push({
      line: record.line,
      field: typeof record.field === "string" ? record.field : "file",
      code: typeof record.code === "string" ? record.code : "",
      message: record.message,
      reason: typeof record.reason === "string" ? record.reason : null,
    });
  }
  return out;
}
