/**
 * 学段刻度（学生端设计稿「设计语言」画板）：同一套结构，按小学 / 初中 / 高中放大字号、圆角与触控尺寸。
 *
 * 学段的来源：学生端契约里没有「我的年级」字段，唯一带学段的是练习选项 `GET /student/practice/options`
 * 的 `stages`（本校题库覆盖的学段）。只有一个学段时用它；多个或取不到时回落「初中」（默认档）。
 * 这是启发式——等 14 阶段名册带上年级再换成学生本人的学段。
 */
import { usePracticeOptions } from "@jianti/api-client";
import type { ReactNode } from "react";

export type Stage = "primary" | "middle" | "high";

export function resolveStage(stages: readonly string[] | undefined): Stage {
  const only = stages && stages.length === 1 ? stages[0] : undefined;
  return only === "primary" || only === "middle" || only === "high" ? only : "middle";
}

export function useStudentStage(): Stage {
  const options = usePracticeOptions();
  return resolveStage(options.data?.stages);
}

/** 在内容外包一层 `data-stage`，`styles/student.css` 按它切换刻度变量。壳外的作答页自己包一层。 */
export function StageScope({ children, className }: { children: ReactNode; className?: string }) {
  const stage = useStudentStage();
  return (
    <div className={className ? `student-stage ${className}` : "student-stage"} data-stage={stage}>
      {children}
    </div>
  );
}
