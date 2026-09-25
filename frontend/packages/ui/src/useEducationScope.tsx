/**
 * 教学范围（学段/学科）偏好，逐字移植自旧 `components/AppShell.tsx` 里的
 * `useEducationScope`/`EducationScopeContext`。
 *
 * 仍然是纯 localStorage（key 沿用旧系统的 `teacher-db-subject`/`teacher-db-stage`），
 * **不是**忘了接后端——后端契约里压根没有这两个字段（不同于 teacherMode，那个至少有
 * 一个 501 的 GET 占位），这是与 teacherMode 不同的、目前完全无法后端化的情况，
 * 见 docs/rebuild/09 范围决策 4。
 *
 * 这里只负责状态与持久化；下拉菜单这类展示细节在 `AppShell.tsx` 里，因为要跟布局绑在一起渲染。
 */
import { createContext, useContext, useEffect, useMemo, useState, type ReactNode } from "react";

import { isEducationStage, subjects, type EducationStage } from "@jianti/domain";

export interface EducationScopeValue {
  subject: string;
  stage: EducationStage;
  setSubject: (value: string) => void;
  setStage: (value: EducationStage) => void;
}

const DEFAULT_SCOPE: EducationScopeValue = {
  subject: "数学",
  stage: "middle",
  setSubject: () => undefined,
  setStage: () => undefined,
};

const EducationScopeContext = createContext<EducationScopeValue>(DEFAULT_SCOPE);

export function useEducationScope(): EducationScopeValue {
  return useContext(EducationScopeContext);
}

const SUBJECT_STORAGE_KEY = "teacher-db-subject";
const STAGE_STORAGE_KEY = "teacher-db-stage";

export function EducationScopeProvider({ children }: { children: ReactNode }) {
  const [subject, setSubjectState] = useState("数学");
  const [stage, setStageState] = useState<EducationStage>("middle");

  useEffect(() => {
    const savedSubject = window.localStorage.getItem(SUBJECT_STORAGE_KEY);
    const savedStage = window.localStorage.getItem(STAGE_STORAGE_KEY);
    const frame = window.requestAnimationFrame(() => {
      if (savedSubject && subjects.includes(savedSubject as (typeof subjects)[number])) setSubjectState(savedSubject);
      if (isEducationStage(savedStage)) setStageState(savedStage);
    });
    return () => window.cancelAnimationFrame(frame);
  }, []);

  const value = useMemo<EducationScopeValue>(() => ({
    subject,
    stage,
    setSubject: (nextValue) => {
      setSubjectState(nextValue);
      window.localStorage.setItem(SUBJECT_STORAGE_KEY, nextValue);
    },
    setStage: (nextValue) => {
      setStageState(nextValue);
      window.localStorage.setItem(STAGE_STORAGE_KEY, nextValue);
    },
  }), [stage, subject]);

  return <EducationScopeContext.Provider value={value}>{children}</EducationScopeContext.Provider>;
}
