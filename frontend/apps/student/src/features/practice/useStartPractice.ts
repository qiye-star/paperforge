/**
 * 发起一组练习并跳到 `/practice/:sessionId`。练习页的「开始练习」、错题本的「重做」、成绩页的「去重做」共用。
 * 错误按 `error.code` 转成可读文案（`practiceErrorMessage`）。
 */
import { useCreatePracticeSession, type PracticeCreateRequest } from "@jianti/api-client";
import { useState } from "react";
import { useNavigate } from "react-router";

import { practiceErrorMessage } from "./practiceModel";

export function useStartPractice() {
  const navigate = useNavigate();
  const create = useCreatePracticeSession();
  const [error, setError] = useState<string | null>(null);
  /** 当前正在发起的那一次的标识（哪张卡片上的按钮在转），调用方自己定。 */
  const [pendingKey, setPendingKey] = useState<string | null>(null);

  function start(body: PracticeCreateRequest, key = "default") {
    setError(null);
    setPendingKey(key);
    create.mutate(body, {
      onSuccess: (session) => {
        setPendingKey(null);
        navigate(`/practice/${encodeURIComponent(session.id)}`);
      },
      onError: (reason) => {
        setPendingKey(null);
        setError(practiceErrorMessage(reason));
      },
    });
  }

  return { start, pending: create.isPending, pendingKey, error, clearError: () => setError(null) };
}
