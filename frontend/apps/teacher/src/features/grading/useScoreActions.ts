/**
 * 单份单题的「采纳」「改分」动作（按题目 / 按学生两个视图共用），带每行各自的进行中与错误状态。
 *
 * 查询层的批改 mutation URL 里只带 `submissionId`，**必须手传 `assignmentId`** 才能让失效逻辑找到正确的缓存键
 * （`grading.ts` 顶部注释、计划 Task 15 开工须知）。页面不做本地乐观修补：成功后等失效重取的服务端权威值。
 *
 * 13 审查 M4（采纳双击）：进行中状态要一直持续到**失效重取完成**——查询层的 mutation 在 `onSuccess` 里 return
 * 失效的 Promise，`mutateAsync` 等重取回来才 resolve；此外用一个同步的 `inFlight` ref 挡住同一份同一题的
 * 重复调用（连按两次 Enter 时第二次 keydown 可能早于 React 重渲染，只看 state 挡不住）。
 */
import { useAdoptAiScore, useSetSubmissionScore } from "@jianti/api-client";
import { useCallback, useRef, useState } from "react";

import { describeGradingError } from "./gradingModel";

export function scoreKey(submissionId: string, questionId: string): string {
  return `${submissionId}:${questionId}`;
}

export interface ScoreActions {
  adopt: (submissionId: string, questionId: string) => Promise<void>;
  setScore: (submissionId: string, questionId: string, score: number, comment: string | null) => Promise<void>;
  isBusy: (submissionId: string, questionId: string) => boolean;
  errorOf: (submissionId: string, questionId: string) => string | null;
}

export function useScoreActions(assignmentId: string): ScoreActions {
  const adoptMutation = useAdoptAiScore();
  const setScoreMutation = useSetSubmissionScore();
  const [busy, setBusy] = useState<ReadonlySet<string>>(new Set());
  const [errors, setErrors] = useState<Readonly<Record<string, string>>>({});

  const inFlight = useRef(new Set<string>());

  const run = useCallback(async (key: string, action: () => Promise<unknown>) => {
    // 同一份同一题已有请求在路上（含其后的失效重取）：直接忽略，不重复请求、不误报错误。
    if (inFlight.current.has(key)) return;
    inFlight.current.add(key);
    setBusy((previous) => new Set(previous).add(key));
    setErrors((previous) => {
      if (!(key in previous)) return previous;
      const next = { ...previous };
      delete next[key];
      return next;
    });
    try {
      await action();
    } catch (error) {
      setErrors((previous) => ({ ...previous, [key]: describeGradingError(error) }));
    } finally {
      inFlight.current.delete(key);
      setBusy((previous) => {
        const next = new Set(previous);
        next.delete(key);
        return next;
      });
    }
  }, []);

  const adopt = useCallback(
    (submissionId: string, questionId: string) =>
      run(scoreKey(submissionId, questionId), () =>
        adoptMutation.mutateAsync({ submissionId, questionId, assignmentId }),
      ),
    [adoptMutation, assignmentId, run],
  );

  const setScore = useCallback(
    (submissionId: string, questionId: string, score: number, comment: string | null) =>
      run(scoreKey(submissionId, questionId), () =>
        setScoreMutation.mutateAsync({ submissionId, questionId, assignmentId, body: { score, comment } }),
      ),
    [assignmentId, run, setScoreMutation],
  );

  return {
    adopt,
    setScore,
    isBusy: (submissionId, questionId) => busy.has(scoreKey(submissionId, questionId)),
    errorOf: (submissionId, questionId) => errors[scoreKey(submissionId, questionId)] ?? null,
  };
}
