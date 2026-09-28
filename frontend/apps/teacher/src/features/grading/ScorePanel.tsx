/**
 * 给分栏（按题目 / 按学生两个视图共用）：当前分数、「自动给分 N 分」原始分、评语、要点勾选状态、「采纳」、改分输入。
 *
 * - 红圈（朱红）只给「需要老师处理」：`needsReview` 的作答分数圈、置信度低且还没确认的标签（决策 46）。
 *   采纳 / 改分之后 `needsReview` 变假，红圈随之消失，「置信度低」退成中性标签（仍提示这条分是怎么来的）。
 * - 改分后 `gradedBy = teacher`，`aiScore` 保留（R2）——「自动给分 N 分」这一行照样显示原始分。
 * - 改分输入 0～满分、0.5 步长；校验在前端先做一遍（`validateScoreInput`），服务端 422 兜底。
 * - `locked`（作业已关闭，13 审查 I3）：改分、评语、「采纳」全部禁用并带 `title` 说明，改分框里的 Enter 也不提交。
 */
import type { ScoreResult } from "@jianti/api-client";
import { Check, X } from "lucide-react";
import { useEffect, useId, useState } from "react";

import { CLOSED_WRITE_HINT, formatScore, SCORE_STEP, scoreStateLabel, validateScoreInput } from "./gradingModel";

export interface ScorePanelProps {
  score: ScoreResult;
  maxScore: number;
  busy?: boolean;
  /** 作业已关闭：所有写操作禁用。 */
  locked?: boolean;
  error?: string | null;
  /** 学生交了没有：没交时不亮「待复核」、状态词显示「未交」（老师仍可给纸质作业打分）。 */
  submitted?: boolean;
  onAdopt: () => void;
  onSetScore: (score: number, comment: string | null) => void;
}

export function ScorePanel({
  score, maxScore, busy = false, locked = false, error = null, submitted = true, onAdopt, onSetScore,
}: ScorePanelProps) {
  const inputId = useId();
  const [draft, setDraft] = useState(score.score === null ? "" : String(score.score));
  const [comment, setComment] = useState(score.comment ?? "");
  const [inputError, setInputError] = useState<string | null>(null);

  // 服务端值变了（采纳 / 改分 / 驳回之后重取）→ 输入框跟上。
  useEffect(() => {
    setDraft(score.score === null ? "" : String(score.score));
    setInputError(null);
  }, [score.score]);
  useEffect(() => {
    setComment(score.comment ?? "");
  }, [score.comment]);

  const attention = submitted && score.needsReview;
  const canAdopt = score.aiScore !== null && !score.confirmed;
  const disabled = busy || locked;
  const lockTitle = locked ? CLOSED_WRITE_HINT : undefined;

  function submitScore() {
    if (locked) return;
    const parsed = validateScoreInput(draft, maxScore);
    if ("error" in parsed) {
      setInputError(parsed.error);
      return;
    }
    setInputError(null);
    const trimmed = comment.trim();
    onSetScore(parsed.score, trimmed === "" ? null : trimmed);
  }

  return (
    <div
      className="grading-score"
      data-needs-review={score.needsReview ? "true" : "false"}
      data-low-confidence={score.lowConfidence ? "true" : "false"}
      data-graded-by={score.gradedBy ?? ""}
    >
      <div className="grading-score-head">
        <span className={attention ? "grading-score-value is-attention" : "grading-score-value"} aria-label={`当前 ${formatScore(score.score)} 分`}>
          {formatScore(score.score)}
        </span>
        <span className="grading-score-max muted">/ {formatScore(maxScore)} 分</span>
        <span className={attention ? "tag attention grading-score-state" : "tag grading-score-state"}>{scoreStateLabel(score, submitted)}</span>
        {score.lowConfidence ? (
          <span className={attention ? "tag attention grading-low-confidence" : "tag grading-low-confidence"}>置信度低</span>
        ) : null}
      </div>

      {score.aiScore !== null ? (
        <p className="grading-ai-line muted">自动给分 {formatScore(score.aiScore)} 分</p>
      ) : null}
      {score.aiComment ? (
        <p className="grading-ai-comment">
          <span className="muted">评语</span> {score.aiComment}
        </p>
      ) : null}
      {score.aiKeyPoints && score.aiKeyPoints.length > 0 ? (
        <ul className="grading-key-points" aria-label="要点">
          {score.aiKeyPoints.map((point, index) => (
            <li key={`${index}-${point.point}`} data-earned={point.earned ? "true" : "false"}>
              {point.earned ? (
                <Check size={14} aria-label="已得分" />
              ) : (
                <X size={14} aria-label="未得分" />
              )}
              <span>{point.point}</span>
            </li>
          ))}
        </ul>
      ) : null}

      <div className="grading-score-actions">
        <label className="sr-only" htmlFor={inputId}>改分</label>
        <input
          id={inputId}
          className="grading-score-input"
          type="number"
          inputMode="decimal"
          min={0}
          max={maxScore}
          step={SCORE_STEP}
          value={draft}
          aria-label="改分"
          aria-invalid={inputError ? true : undefined}
          disabled={disabled}
          title={lockTitle}
          onChange={(event) => setDraft(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter") {
              event.preventDefault();
              submitScore();
            }
          }}
        />
        <input
          className="grading-comment-input"
          type="text"
          maxLength={1000}
          placeholder="本题评语（选填）"
          aria-label="本题评语"
          value={comment}
          disabled={disabled}
          title={lockTitle}
          onChange={(event) => setComment(event.target.value)}
        />
        <button type="button" className="btn btn-sm" data-action="set-score" disabled={disabled} title={lockTitle} onClick={submitScore}>
          改分
        </button>
        <button
          type="button"
          className="btn btn-sm btn-primary"
          data-action="adopt"
          disabled={disabled || !canAdopt}
          title={lockTitle}
          onClick={onAdopt}
        >
          采纳
        </button>
      </div>
      {inputError || error ? (
        <p className="grading-score-error" role="alert">
          {inputError ?? error}
        </p>
      ) : null}
    </div>
  );
}
