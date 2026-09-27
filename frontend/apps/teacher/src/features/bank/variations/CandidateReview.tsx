/**
 * 变式候选的审阅区（Task 16 brief；布局与文案照旧 `components/QuestionBank.tsx` 的 `variationResult` 一节）。
 *
 * 纯展示 + 回调：勾选状态在 `variationRunMachine` 里（`selected`，打开时全部预选），采用 / 放弃由
 * `useVariationRun` 发请求。渲染成对话框的三段直接子节点（候选区、错误、底栏），好让旧样式
 * `.variation-dialog > .form-error` / `.variation-dialog > footer`（吸底）原样生效。
 *
 * 摘要行在旧版之上多了「规则层淘汰 M 道」（`workflow.rejectedCandidateCount`，规格 §4.2「阶段可追溯」），
 * 有淘汰原因时它是个开关，展开 `workflow.rejectedReasons`。
 */
import { useState } from "react";
import { Check, LoaderCircle } from "lucide-react";

import { MathText } from "@jianti/ui";
import type { VariationRunOut, components } from "@jianti/api-client";

type VariationCandidateOut = components["schemas"]["VariationCandidateOut"];
type VariationReviewStatus = components["schemas"]["VariationReviewStatus"];

export interface CandidateReviewProps {
  run: VariationRunOut;
  /** 勾选的候选 id（按候选顺序）。 */
  selected: readonly string[];
  /** 正在采用 / 放弃：两个按钮与勾选都锁住。 */
  busy: "accepting" | "discarding" | null;
  error: string | null;
  onToggle: (candidateId: string) => void;
  onAccept: () => void;
  onDiscard: () => void;
}

const VERDICT_LABELS: Readonly<Record<VariationReviewStatus, string>> = {
  revised: "审校后已修订",
  passed: "审校通过",
  rules_passed: "规则通过",
};

/** 题图 DSL 的 `altText`（`diagram` 在契约里是开放对象，只认字符串）。 */
function diagramAltText(candidate: VariationCandidateOut): string {
  const altText = candidate.question.diagram?.altText;
  return typeof altText === "string" ? altText : "";
}

function CandidateCard({
  candidate,
  checked,
  disabled,
  onToggle,
}: {
  candidate: VariationCandidateOut;
  checked: boolean;
  disabled: boolean;
  onToggle: () => void;
}) {
  const { question, review } = candidate;
  const altText = diagramAltText(candidate);
  return (
    <article className={`variation-candidate${checked ? " selected" : ""}`} data-candidate-id={candidate.id}>
      <button
        type="button"
        className="variation-candidate-check"
        aria-pressed={checked}
        aria-label={`${checked ? "取消采用" : "采用"}候选 ${candidate.ordinal}`}
        disabled={disabled}
        onClick={onToggle}
      >
        {checked ? <Check size={12} /> : null}
      </button>
      <div className="variation-candidate-content">
        <header>
          <b>候选 {candidate.ordinal}</b>
          <span className={`review-verdict ${review.status}`}>
            {VERDICT_LABELS[review.status]}
            {review.score !== null ? ` · ${review.score} 分` : ""}
          </span>
        </header>
        <div className="candidate-stem">
          <MathText text={question.stem} />
        </div>
        {candidate.diagramPreviewUrl ? (
          <figure className="candidate-diagram">
            <img src={candidate.diagramPreviewUrl} alt={altText || `候选 ${candidate.ordinal} 题图`} />
            {altText ? <figcaption>{altText}</figcaption> : null}
          </figure>
        ) : null}
        {question.options.length > 0 ? (
          <div className="candidate-options">
            {question.options.map((option) => (
              <span key={option.key}>
                <b>{option.key}</b>
                <MathText text={option.content} />
              </span>
            ))}
          </div>
        ) : null}
        <details>
          <summary>查看答案与解析</summary>
          <div>
            <b>答案</b>
            <MathText text={question.answer} />
          </div>
          <div>
            <b>解析</b>
            <MathText text={question.analysis} />
          </div>
        </details>
        {question.changeNote ? <p className="candidate-change">变化：{question.changeNote}</p> : null}
        {review.issues.length > 0 ? <p className="candidate-issues">审校发现并处理：{review.issues.join("；")}</p> : null}
      </div>
    </article>
  );
}

export function CandidateReview({ run, selected, busy, error, onToggle, onAccept, onDiscard }: CandidateReviewProps) {
  const [reasonsOpen, setReasonsOpen] = useState(false);
  const { workflow } = run;
  const selectedIds = new Set(selected);
  const rejectedLabel = `规则层淘汰 ${workflow.rejectedCandidateCount} 道`;
  const hasReasons = workflow.rejectedCandidateCount > 0 && workflow.rejectedReasons.length > 0;

  const summaryParts: string[] = [];
  if (workflow.generator) summaryParts.push(`命题：${workflow.generator}`);
  if (workflow.reviewer) summaryParts.push(`审校：${workflow.reviewer}`);
  if (workflow.revised) summaryParts.push(`修订 ${workflow.revised} 道`);

  return (
    <>
      <div className="variation-candidate-area">
        <div className="variation-workflow-summary">
          <span>
            <Check size={13} /> {run.qualityMode === "reviewed" ? "独立审校完成" : "规则校验完成"}
          </span>
          <small>
            {summaryParts.map((part) => `${part} · `).join("")}
            {hasReasons ? (
              <button
                type="button"
                className="variation-rejected-toggle"
                aria-expanded={reasonsOpen}
                onClick={() => setReasonsOpen((open) => !open)}
              >
                {rejectedLabel}
              </button>
            ) : (
              <span className="variation-rejected-count">{rejectedLabel}</span>
            )}
          </small>
        </div>
        {hasReasons && reasonsOpen ? (
          <ul className="variation-rejected-reasons" aria-label="规则层淘汰原因">
            {workflow.rejectedReasons.map((reason, index) => (
              <li key={index}>{reason}</li>
            ))}
          </ul>
        ) : null}
        <div className="variation-candidate-list">
          {run.candidates.map((candidate) => (
            <CandidateCard
              key={candidate.id}
              candidate={candidate}
              checked={selectedIds.has(candidate.id)}
              disabled={busy !== null}
              onToggle={() => onToggle(candidate.id)}
            />
          ))}
        </div>
      </div>

      {error ? (
        <p className="form-error" role="alert">
          {error}
        </p>
      ) : null}

      <footer>
        <p>
          已选 {selected.length} / {run.candidates.length} 道；只有点击“采用已选”后才会进入正式题库。
        </p>
        <div>
          <button type="button" className="btn" disabled={busy !== null} onClick={onDiscard}>
            {busy === "discarding" ? "放弃中…" : "放弃本批"}
          </button>
          <button
            type="button"
            className="btn btn-primary"
            disabled={selected.length === 0 || busy !== null}
            onClick={onAccept}
          >
            {busy === "accepting" ? <LoaderCircle size={14} className="spin" /> : <Check size={14} />}{" "}
            {busy === "accepting" ? "正在入库…" : `采用已选 (${selected.length})`}
          </button>
        </div>
      </footer>
    </>
  );
}
