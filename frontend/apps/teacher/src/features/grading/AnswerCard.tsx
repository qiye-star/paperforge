/**
 * 一份作答卡片（按题目视图的一格 / 按学生视图的一题）：头部（学生或题号）+ 作答内容 + 给分栏。
 * `active` 是键盘 J/K 的当前项（藏青描边，不是红圈），数字键打分也只作用在这一份上；需要老师处理的卡片描边用朱红浅线（决策 46）。
 * `objective`（选择题）与 `renderCommentTools`（评语模板插槽）原样转给 ScorePanel。
 */
import type { QuestionAnswers, ScoreResult } from "@jianti/api-client";
import { useEffect, useRef, type ReactNode } from "react";

import { AnswerContent } from "./AnswerContent";
import { ScorePanel, type CommentToolsRenderer, type ObjectiveInfo } from "./ScorePanel";

type Answer = QuestionAnswers["answers"][number]["answer"];

export interface AnswerCardProps {
  cardKey: string;
  heading: ReactNode;
  studentName: string;
  answer: Answer;
  score: ScoreResult;
  maxScore: number;
  active: boolean;
  busy: boolean;
  /** 作业已关闭：给分栏的写操作全部禁用（13 审查 I3）。 */
  locked?: boolean;
  /** 学生交了没有（见 ScorePanel）。 */
  submitted?: boolean;
  error: string | null;
  onActivate: () => void;
  onAdopt: () => void;
  onSetScore: (score: number, comment: string | null) => void;
  /** 选择题：给分栏默认只读（追加需求 1）。 */
  objective?: ObjectiveInfo | null;
  renderCommentTools?: CommentToolsRenderer;
  children?: ReactNode;
}

export function AnswerCard({
  cardKey, heading, studentName, answer, score, maxScore, active, busy, locked = false, submitted = true, error, onActivate, onAdopt, onSetScore,
  objective = null, renderCommentTools, children,
}: AnswerCardProps) {
  const ref = useRef<HTMLElement>(null);
  useEffect(() => {
    if (!active) return;
    const element = ref.current;
    // happy-dom 没有 scrollIntoView；真浏览器里把键盘选中的卡片滚进视口。
    if (element && typeof element.scrollIntoView === "function") element.scrollIntoView({ block: "nearest" });
  }, [active]);

  const classes = ["grading-answer-card", submitted && score.needsReview && "is-attention", active && "is-active"].filter(Boolean).join(" ");
  return (
    <article
      ref={ref}
      className={classes}
      data-card-key={cardKey}
      data-active={active ? "true" : "false"}
      tabIndex={-1}
      onFocus={onActivate}
      onClick={onActivate}
    >
      <header className="grading-answer-head">{heading}</header>
      {children}
      <AnswerContent answer={answer} studentName={studentName} />
      <ScorePanel
        score={score}
        maxScore={maxScore}
        busy={busy}
        locked={locked}
        submitted={submitted}
        error={error}
        active={active}
        objective={objective}
        renderCommentTools={renderCommentTools}
        onAdopt={onAdopt}
        onSetScore={onSetScore}
      />
    </article>
  );
}
