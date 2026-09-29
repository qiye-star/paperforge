/**
 * 给分栏（按题目 / 按学生两个视图共用）：当前分数、「自动给分 N 分」原始分、评语、要点勾选状态、「采纳」、分数按钮排。
 *
 * - 红圈（朱红）只给「需要老师处理」：`needsReview` 的作答分数圈、置信度低且还没确认的标签（决策 46）。
 *   采纳 / 改分之后 `needsReview` 变假，红圈随之消失，「置信度低」退成中性标签（仍提示这条分是怎么来的）。
 * - 改分后 `gradedBy = teacher`，`aiScore` 保留（R2）——「自动给分 N 分」这一行照样显示原始分。
 * - **分数按钮排**（追加需求 2，替换原来的数字输入框）：0、1 … 满分的整数部分，超过 10 个折成两行；「+½」切换在所选整数上
 *   加 0.5（不超过满分；满分是 x.5 时开着半分按 x 就是满分）。**点一个分数即提交**（连同评语框里的内容），不再有「改分」确认键；
 *   开着半分时的按钮、数字键同样叠加 0.5。当前分高亮（`aria-pressed`），自动给分的那个数带一个下划点（`data-auto`，
 *   `aria-label` 写明「自动给分」）。提交中先高亮所选分数；失败时回到服务端值（`busy` 结束即丢弃草稿），错误就地显示。
 * - 切换半分时若已有分数，立即按「整数部分 + 0.5 / 去掉 0.5」提交；超过满分则只切换开关、不提交。
 * - 键盘（`active` 时）：数字键 / `.` / `h`，见 `useScoreKeys`；Enter 仍是「采纳」（`useGradingKeys`）。
 * - 评语框：回车或「保存评语」按当前分数连同评语一起提交（接口只有一个改分端点）；`renderCommentTools` 是评语模板的预留插槽，
 *   拿到 `insert(text)` / `disabled` / `focusInput()`（批改台接的是 `CommentTemplatePicker`）。
 * - **选择题**（`objective`，追加需求 1）：已自动判分、不需要老师处理时默认只读——「自动判分 N 分」+ 学生选项 / 正确答案对照
 *   +「改分」按钮，点开才出现分数按钮排（改分后照常 `graded_by = teacher`，重取后收回只读）。需要处理的选择题直接给按钮排。
 * - `locked`（作业已关闭，13 审查 I3）：分数按钮、半分、评语、「采纳」「改分」全部禁用并带 `title` 说明，键盘也不打分。
 */
import type { ScoreResult } from "@jianti/api-client";
import { Check, X } from "lucide-react";
import { useEffect, useRef, useState, type CSSProperties, type ReactNode } from "react";

import {
  appendComment,
  autoScoreOf,
  CLOSED_WRITE_HINT,
  composeScore,
  formatChoiceKeys,
  formatScore,
  hasHalf,
  SCORE_BUTTONS_PER_ROW,
  scoreButtonValues,
  scoreStateLabel,
} from "./gradingModel";
import { useScoreKeys } from "./useScoreKeys";

/** 选择题的只读对照所需的信息。 */
export interface ObjectiveInfo {
  choiceKeys: readonly string[] | null;
  correctAnswer: string | null;
}

/** 评语模板插槽拿到的东西：往评语框插文字、评语框是否禁用（及其 title）、把焦点还给评语框。 */
export interface CommentToolsApi {
  insert: (text: string) => void;
  disabled: boolean;
  title?: string;
  focusInput: () => void;
}

/** 评语模板插槽：返回要放在评语框旁边的控件（批改台接的是「常用评语」弹出层）。 */
export type CommentToolsRenderer = (api: CommentToolsApi) => ReactNode;

export interface ScorePanelProps {
  score: ScoreResult;
  maxScore: number;
  busy?: boolean;
  /** 作业已关闭：所有写操作禁用。 */
  locked?: boolean;
  error?: string | null;
  /** 学生交了没有：没交时不亮「待复核」、状态词显示「未交」（老师仍可给纸质作业打分）。 */
  submitted?: boolean;
  /** 键盘当前卡片：数字键打分只作用在这一份上。 */
  active?: boolean;
  /** 选择题：默认只读，「改分」展开。 */
  objective?: ObjectiveInfo | null;
  renderCommentTools?: CommentToolsRenderer;
  onAdopt: () => void;
  onSetScore: (score: number, comment: string | null) => void;
}

export function ScorePanel({
  score, maxScore, busy = false, locked = false, error = null, submitted = true, active = false, objective = null,
  renderCommentTools, onAdopt, onSetScore,
}: ScorePanelProps) {
  const [comment, setComment] = useState(score.comment ?? "");
  const [half, setHalf] = useState(hasHalf(score.score));
  /** 提交中的所选分数（只在 `busy` 期间显示；失败 / 成功后都回到服务端值）。 */
  const [draft, setDraft] = useState<number | null>(null);
  const [editing, setEditing] = useState(false);
  const commentRef = useRef<HTMLInputElement>(null);

  // 服务端值变了（采纳 / 改分 / 驳回之后重取）→ 评语框、半分开关跟上，选择题收回只读。
  useEffect(() => {
    setComment(score.comment ?? "");
  }, [score.comment]);
  useEffect(() => {
    setHalf(hasHalf(score.score));
    setEditing(false);
  }, [score.score, score.gradedBy]);
  // 请求结束（成功已重取 / 失败）→ 丢弃草稿，半分开关回到服务端值（失败回滚）。
  useEffect(() => {
    if (busy) return;
    setDraft(null);
    setHalf(hasHalf(score.score));
  }, [busy, score.score]);

  const attention = submitted && score.needsReview;
  const canAdopt = score.aiScore !== null && !score.confirmed;
  const disabled = busy || locked;
  const lockTitle = locked ? CLOSED_WRITE_HINT : undefined;
  const readOnly = objective !== null && !attention && !editing;
  const selected = busy && draft !== null ? draft : score.score;
  const autoValue = autoScoreOf(score);
  const values = scoreButtonValues(maxScore);
  const twoRows = values.length > SCORE_BUTTONS_PER_ROW;
  const trimmedComment = comment.trim();
  const commentChanged = trimmedComment !== (score.comment ?? "").trim();

  function submit(value: number) {
    if (disabled) return;
    setDraft(value);
    onSetScore(value, trimmedComment === "" ? null : trimmedComment);
  }

  function pick(integer: number) {
    const value = composeScore(integer, half, maxScore);
    if (value === null) return;
    submit(value);
  }

  function toggleHalf() {
    if (disabled) return;
    const next = !half;
    setHalf(next);
    if (selected === null) return;
    const value = composeScore(Math.floor(selected), next, maxScore);
    if (value !== null && value !== selected) submit(value);
  }

  function saveComment() {
    if (disabled || score.score === null || !commentChanged) return;
    submit(score.score);
  }

  useScoreKeys({ enabled: active && !disabled && !readOnly, maxScore, onPick: pick, onToggleHalf: toggleHalf });

  return (
    <div
      className="grading-score"
      data-needs-review={score.needsReview ? "true" : "false"}
      data-low-confidence={score.lowConfidence ? "true" : "false"}
      data-graded-by={score.gradedBy ?? ""}
      data-readonly={readOnly ? "true" : "false"}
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

      {objective ? (
        <p className="grading-choice-compare">
          <span className="muted">学生选项</span> <b>{formatChoiceKeys(objective.choiceKeys) || "未作答"}</b>
          <span className="muted">正确答案</span> <b>{objective.correctAnswer?.trim() || "无标准答案"}</b>
        </p>
      ) : null}

      {readOnly ? (
        <div className="grading-score-readonly">
          <span className="grading-auto-line">
            {score.gradedBy === "auto"
              ? `自动判分 ${formatScore(score.score)} 分`
              : `${scoreStateLabel(score, submitted)} ${formatScore(score.score)} 分`}
          </span>
          <button
            type="button"
            className="btn btn-sm"
            data-action="edit-score"
            disabled={locked}
            title={lockTitle}
            onClick={() => setEditing(true)}
          >
            改分
          </button>
        </div>
      ) : (
        <>
          <div className="grading-score-picker">
            <div
              className={twoRows ? "grading-score-buttons is-two-rows" : "grading-score-buttons"}
              role="group"
              aria-label="选择分数"
              style={twoRows ? ({ "--score-cols": Math.ceil(values.length / 2) } as CSSProperties) : undefined}
            >
              {values.map((integer) => {
                const target = composeScore(integer, half, maxScore);
                const isAuto = autoValue !== null && Math.floor(autoValue) === integer;
                const pressed = selected !== null && Math.floor(selected) === integer;
                return (
                  <button
                    key={integer}
                    type="button"
                    className="grading-score-btn"
                    data-score={integer}
                    data-auto={isAuto ? "true" : undefined}
                    aria-pressed={pressed}
                    aria-label={`${integer} 分${isAuto ? `（自动给分 ${formatScore(autoValue)} 分）` : ""}`}
                    disabled={disabled || target === null}
                    title={lockTitle}
                    onClick={() => pick(integer)}
                  >
                    {integer}
                    {isAuto ? <span className="grading-score-auto-dot" aria-hidden="true" /> : null}
                  </button>
                );
              })}
            </div>
            <button
              type="button"
              className="grading-score-btn grading-score-half"
              data-action="half"
              aria-pressed={half}
              aria-label="加半分"
              disabled={disabled || maxScore < 0.5}
              title={lockTitle ?? "在所选分数上加 0.5（快捷键 . 或 H）"}
              onClick={toggleHalf}
            >
              +½
            </button>
            {autoValue !== null ? (
              <span className="grading-score-legend muted">
                <span className="grading-score-auto-dot is-legend" aria-hidden="true" />
                自动给分
              </span>
            ) : null}
          </div>
          <div className="grading-score-actions">
            <input
              ref={commentRef}
              className="grading-comment-input"
              type="text"
              maxLength={1000}
              placeholder="本题评语（选填）"
              aria-label="本题评语"
              value={comment}
              disabled={disabled}
              title={lockTitle}
              onChange={(event) => setComment(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Enter" && !event.nativeEvent.isComposing) {
                  event.preventDefault();
                  saveComment();
                }
              }}
            />
            {renderCommentTools ? (
              <span className="grading-comment-tools">{renderCommentTools({
                  insert: (text) => setComment((current) => appendComment(current, text)),
                  disabled,
                  title: lockTitle,
                  focusInput: () => commentRef.current?.focus(),
                })}</span>
            ) : null}
            {commentChanged && score.score !== null ? (
              <button type="button" className="btn btn-sm" data-action="save-question-comment" disabled={disabled} title={lockTitle} onClick={saveComment}>
                保存评语
              </button>
            ) : null}
            {objective && editing ? (
              <button type="button" className="btn btn-sm btn-ghost" data-action="cancel-edit" onClick={() => setEditing(false)}>
                收起
              </button>
            ) : null}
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
        </>
      )}
      {error ? (
        <p className="grading-score-error" role="alert">
          {error}
        </p>
      ) : null}
    </div>
  );
}
