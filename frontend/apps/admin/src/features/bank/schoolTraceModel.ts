/**
 * 校本题详情「来源」时间线的纯映射：`QuestionTraceOut.steps` → `Stepper` 的步骤。
 * 校管视角没有学校名（服务端恒为 null），步骤标题直接用服务端给的中文；说明行由 detail 拼出。
 * 缺事实的步骤服务端不下发，这里不补。最新的一步标为「当前」，之前的都是「已完成」。
 */
import type { QuestionTrace, QuestionTraceStep } from "@jianti/api-client";
import type { StepperStep } from "@jianti/ui";

import { sharedTimeText } from "./bankModel";

function join(parts: readonly (string | null | undefined | false)[]): string | undefined {
  const text = parts.filter(Boolean).join(" · ");
  return text || undefined;
}

/** 一步的说明行（谁、在哪份原卷的哪个位置、影响面）。 */
export function traceStepMeta(step: QuestionTraceStep): string | undefined {
  const d = step.detail;
  switch (step.key) {
    case "uploaded":
      return join([
        step.actor ?? "未知教师",
        d.documentName,
        d.sectionName,
        d.questionNumber ? `第 ${d.questionNumber} 题` : null,
        d.pageNumber ? `第 ${d.pageNumber} 页` : null,
      ]);
    case "reviewed":
      return "老师对照原卷确认无误后入库";
    case "shared":
      return step.actor ? `${step.actor} 共享给全校教师` : "共享给全校教师";
    case "referenced":
      return join([`${d.paperCount ?? 0} 份试卷`, `${d.assignmentCount ?? 0} 份作业`]);
    case "adopted":
      return d.sourceDeleted ? "源题已被删除" : join([step.actor]);
    case "source_school":
      return d.schoolName ?? undefined;
    default:
      return join([step.actor]);
  }
}

export function traceToSteps(trace: QuestionTrace | undefined | null): StepperStep[] {
  const steps = trace?.steps ?? [];
  return steps.map((step, index) => ({
    key: step.key,
    title: step.title,
    meta: traceStepMeta(step),
    time: step.at ? sharedTimeText(step.at) : undefined,
    status: index === steps.length - 1 ? ("current" as const) : ("done" as const),
  }));
}

/** 引用清单的「共 N 份，仅列出前 M 份」提示；没被截断时为 null。 */
export function referenceOverflow(total: number, shown: number): string | null {
  return total > shown ? `共 ${total} 份，仅列出最近 ${shown} 份` : null;
}
