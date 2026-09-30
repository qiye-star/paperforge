/**
 * 题目溯源的纯映射（14 G1，R3）：`trace.steps` → `Stepper` 的步骤；引用清单 → 展示行 +「另有 N 项」。
 * 服务端已按固定顺序给出步骤（缺事实的不出现），前端只负责文案，不重新排序、不猜缺失的步骤。
 * 步骤时间是审计口径；`reviewed` 步没有审核人（库里没有）。
 */
import type { QuestionTrace, TraceReferences, TraceStep } from "@jianti/api-client";
import type { StepperStep } from "@jianti/ui";

/** 「2026-09-30 14:05」；空或无效 → undefined（不渲染时间）。 */
export function formatTraceTime(iso: string | null | undefined): string | undefined {
  if (!iso) return undefined;
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return undefined;
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function join(parts: (string | null | undefined | false)[]): string | undefined {
  const text = parts.filter(Boolean).join(" · ");
  return text || undefined;
}

function stepMeta(step: TraceStep): string | undefined {
  const d = step.detail;
  switch (step.key) {
    case "source_school":
      return d.schoolName ?? undefined;
    case "uploaded":
      return join([
        step.actor ? `上传人 ${step.actor}` : null,
        d.documentName,
        d.sectionName,
        d.questionNumber ? `第 ${d.questionNumber} 题` : null,
        d.pageNumber != null ? `第 ${d.pageNumber} 页` : null,
      ]);
    case "reviewed":
      return join([d.documentName, d.questionNumber ? `第 ${d.questionNumber} 题` : null, d.pageNumber != null ? `第 ${d.pageNumber} 页` : null]);
    case "shared":
      return step.actor ? `共享人 ${step.actor}` : undefined;
    case "adopted":
      return join([step.actor ? `操作人 ${step.actor}` : null, d.sourceDeleted ? "源题已被删除，公共题副本不受影响" : null]);
    case "referenced":
      return join([
        `试卷 ${d.paperCount ?? 0} 份`,
        `作业 ${d.assignmentCount ?? 0} 个`,
        d.schoolCount != null ? `涉及 ${d.schoolCount} 所学校` : null,
      ]);
    default:
      return step.actor ?? undefined;
  }
}

/** 最后一步是「当前状态」（aria-current），之前都是已完成；连接线因此恰好填到最后一步。 */
export function traceSteps(trace: Pick<QuestionTrace, "steps">): StepperStep[] {
  const last = trace.steps.length - 1;
  return trace.steps.map((step, index) => ({
    key: step.key,
    title: step.title,
    meta: stepMeta(step),
    time: formatTraceTime(step.at),
    status: index === last ? ("current" as const) : ("done" as const),
  }));
}

export interface ReferenceRow {
  key: string;
  title: string;
  meta: string;
}

export interface ReferenceList {
  rows: ReferenceRow[];
  /** 服务端只返回前若干条，其余的数量；0 = 没有更多。 */
  more: number;
}

export interface ReferenceSummary {
  papers: ReferenceList;
  assignments: ReferenceList;
  totalPapers: number;
  totalAssignments: number;
  empty: boolean;
}

export function referenceSummary(references: TraceReferences): ReferenceSummary {
  const papers: ReferenceRow[] = references.papers.map((paper) => ({
    key: paper.paperId,
    title: paper.title,
    meta: join([paper.tenantName, paper.creatorName, formatTraceTime(paper.updatedAt)]) ?? "",
  }));
  const assignments: ReferenceRow[] = references.assignments.map((assignment) => ({
    key: assignment.assignmentId,
    title: assignment.title,
    meta: join([assignment.tenantName, formatTraceTime(assignment.createdAt)]) ?? "",
  }));
  return {
    papers: { rows: papers, more: Math.max(0, references.totalPapers - papers.length) },
    assignments: { rows: assignments, more: Math.max(0, references.totalAssignments - assignments.length) },
    totalPapers: references.totalPapers,
    totalAssignments: references.totalAssignments,
    empty: references.totalPapers === 0 && references.totalAssignments === 0,
  };
}
