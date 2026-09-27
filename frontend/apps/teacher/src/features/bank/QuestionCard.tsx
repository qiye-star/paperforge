/**
 * 题库的一张题卡 —— docs/rebuild/11 Task 14、旧 `components/QuestionBank.tsx` 的 `.question-card` 一节拆出来，
 * 叠加 10f 的合并显示（来源行）与本阶段新增的「无答案」标记、材料折叠、变式入口置灰。
 *
 * props-in / callbacks-out：不取数、不认识 `@jianti/api-client` 的 hook——「设为主版本」「拆开」这两个动作
 * 只经 `onSetMain(questionId)`/`onOptOut(questionId)` 回调交给容器（`BankPage`，Task 12）落库；`window.confirm`
 * 在这里发起（拆开没有撤销端点，确认文案照抄审核台 `ReviewPage.tsx::optOutMergeNow`），确认后才调用回调。
 *
 * 「来源行」（10f §七、决策 43）：`sources[0]` 是主版本（服务端 `load_provenance` 保证），卡片底部始终显示它的
 * `formatQuestionSource`；在合并组里（`merge` 非空）时这一行也带「拆开」（同审核台 `MergeNotice`「本题是主版本」
 * 分支——没有「设为主版本」，它已经是了，但「拆开」照给，后端 `optOutQuestionMerge` 对主版本一样生效）。`sources`
 * 还有其余来源时折叠成「另见 N 份」，展开才看得到；这几行非主版本给「设为主版本」、每条都给「拆开」。生成的合成
 * 文档（`document.origin === "generated"`）没有审核台，来源是它自己时不给链接，只是纯文字。
 */
import { useState } from "react";
import { Link } from "react-router";
import {
  Check,
  ChevronDown,
  ImageIcon,
  Pencil,
  WandSparkles,
} from "lucide-react";
import { MathText } from "@jianti/ui";
import { formatQuestionSource, typeLabels } from "@jianti/domain";

import type { components } from "@jianti/api-client";
import { reviewRoutePath } from "../review";

export type BankQuestionOut = components["schemas"]["BankQuestionOut"];
type QuestionSourceOut = components["schemas"]["QuestionSourceOut"];

export interface QuestionCardProps {
  question: BankQuestionOut;
  selected: boolean;
  expanded: boolean;
  onToggleSelect: () => void;
  onToggleExpand: () => void;
  onGenerateVariation: () => void;
  /** 材料「选中整组（N 题）」——参数是材料的 `memberQuestionIds`。 */
  onSelectGroup: (memberQuestionIds: string[]) => void;
  /** 「设为主版本」，只对「其余来源」的某一条生效，参数是那一条的 `questionId`（未必是本卡片自己的 id）。 */
  onSetMain: (questionId: string) => void;
  /**
   * 「拆开」，主版本那一行（在组里时）与「其余来源」的每一条都有，先 `window.confirm` 再调用（没有撤销端点）；
   * 参数是被拆开那条来源的 `questionId`（可能是本卡片自己的 id，也可能是另一条来源的）。
   */
  onOptOut: (questionId: string) => void;
}

/** 旧 `lib/question-text.js::stripLeadingQuestionNumber` 的通用版正则（brief 给定，不再按具体题号做参数化）。 */
const LEADING_QUESTION_NUMBER = /^\s*\d+\s*[.．、。](?!\d)/;

function stripLeadingQuestionNumber(stem: string): string {
  return stem.replace(LEADING_QUESTION_NUMBER, "").trimStart();
}

const VARIATION_BLOCKED_TITLES: Record<NonNullable<BankQuestionOut["variationBlockedReason"]>, string> = {
  not_approved: "复核后可生成",
  needs_review: "复核后可生成",
  is_variation: "已是变式",
  answer_missing: "本题暂无答案，无法生成变式。可先通过答案补录补齐",
};

/** 拆开没有撤销入口——确认文案照抄审核台 `ReviewPage.tsx::optOutMergeNow` 的「已在组里」分支。 */
const OPT_OUT_CONFIRM_MESSAGE = "把这道题从题库的合并卡片里拆出来？它会单独成卡，以后也不再自动合并（不能撤销）。";

/** 生成的合成文档没有审核台：来源恰好是这道题自己所在的那份生成文档时不给链接，只显示文字。 */
function sourceIsLinkable(source: QuestionSourceOut, question: BankQuestionOut): boolean {
  const isOwnDocument = source.documentId === question.document.documentId;
  return !(isOwnDocument && question.document.origin === "generated");
}

function sourceReviewHref(source: QuestionSourceOut): string {
  return `${reviewRoutePath(source.documentId)}?question=${encodeURIComponent(source.questionId)}`;
}

function SourceLabel({ source, question }: { source: QuestionSourceOut; question: BankQuestionOut }) {
  const { title } = formatQuestionSource(source);
  if (!sourceIsLinkable(source, question)) return <span data-question-source-link={source.questionId}>{title}</span>;
  return (
    <Link to={sourceReviewHref(source)} data-question-source-link={source.questionId}>
      {title}
    </Link>
  );
}

function CardSourceRow({
  question,
  onSetMain,
  onOptOut,
}: {
  question: BankQuestionOut;
  onSetMain: (questionId: string) => void;
  onOptOut: (questionId: string) => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const sources = question.sources ?? [];
  const main = sources[0];
  if (!main) return null;
  const others = sources.slice(1);
  const { detail } = formatQuestionSource(main);
  const mainQuestionId = question.merge?.mainQuestionId;

  return (
    <div className="question-source-row" data-question-source-main={main.questionId}>
      <SourceLabel source={main} question={question} />
      <small>{detail}</small>
      {question.merge?.answersDisagree ? (
        <em className="merge-notice-warning" data-source-answers-disagree>
          各来源答案不一致
        </em>
      ) : null}
      {/* 主版本这一行本身就在组里（`merge` 非空）时也能拆开——同 10f 审核台 MergeNotice「本题是主版本」
          分支：没有「设为主版本」（它已经是），但「拆开」照给，否则教师永远没法把当前显示的这一份从
          合并卡片里拆出来（后端 optOutQuestionMerge 对主版本同样生效）。 */}
      {question.merge ? (
        <button
          type="button"
          className="btn btn-small"
          data-source-optout={main.questionId}
          onClick={() => {
            if (window.confirm(OPT_OUT_CONFIRM_MESSAGE)) onOptOut(main.questionId);
          }}
        >
          拆开
        </button>
      ) : null}
      {others.length > 0 ? (
        <button
          type="button"
          className="clear-filter"
          data-question-source-toggle
          onClick={() => setExpanded((value) => !value)}
          aria-expanded={expanded}
        >
          另见 {others.length} 份
        </button>
      ) : null}
      {expanded && others.length > 0 ? (
        <ul className="question-source-others" data-question-source-others>
          {others.map((source) => (
            <li key={source.questionId} data-question-source-other={source.questionId}>
              <SourceLabel source={source} question={question} />
              <small>{formatQuestionSource(source).detail}</small>
              {source.questionId !== mainQuestionId ? (
                <button
                  type="button"
                  className="btn btn-small"
                  data-source-set-main={source.questionId}
                  onClick={() => onSetMain(source.questionId)}
                >
                  设为主版本
                </button>
              ) : null}
              <button
                type="button"
                className="btn btn-small"
                data-source-optout={source.questionId}
                onClick={() => {
                  if (window.confirm(OPT_OUT_CONFIRM_MESSAGE)) onOptOut(source.questionId);
                }}
              >
                拆开
              </button>
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}

function VariationBadges({ question }: { question: BankQuestionOut }) {
  const review = question.variation?.review;
  return (
    <>
      {question.isVariation ? (
        <span className="variation-badge">
          <WandSparkles size={11} /> AI 变式
        </span>
      ) : null}
      {review && review.mode === "multi_agent" ? (
        <span className={`variation-review-badge ${review.status}`}>
          <Check size={10} /> {review.status === "revised" ? "审校后修订" : "双 Agent 审校"}
        </span>
      ) : null}
      {review && review.mode === "rules" ? (
        <span className="variation-review-badge rules">
          <Check size={10} /> 规则校验
        </span>
      ) : null}
    </>
  );
}

function QuestionTags({ tags }: { tags: BankQuestionOut["tags"] }) {
  const list = tags ?? [];
  const shown = list.slice(0, 3);
  const rest = list.length - shown.length;
  return (
    <>
      {shown.map((tag) => (
        <span className="question-tag" key={tag.id} data-tag-source={tag.source}>
          #{tag.name}
          {tag.source === "ai" ? <sup>AI</sup> : null}
        </span>
      ))}
      {rest > 0 ? <span className="question-tag">+{rest}</span> : null}
    </>
  );
}

function QuestionMaterial({
  material,
  onSelectGroup,
}: {
  material: NonNullable<BankQuestionOut["material"]>;
  onSelectGroup: (memberQuestionIds: string[]) => void;
}) {
  return (
    <div className="question-material-row">
      <details className="question-material" data-question-material>
        <summary>阅读材料</summary>
        <div>
          <MathText text={material.content} />
          {material.assets.length > 0 ? (
            <div className="bank-question-assets">
              {material.assets.map((asset) =>
                asset.imageUrl ? (
                  <figure key={asset.id}>
                    <img src={asset.imageUrl} alt={asset.label || "材料图"} />
                    <figcaption>{asset.label || "材料图"}</figcaption>
                  </figure>
                ) : null,
              )}
            </div>
          ) : null}
        </div>
      </details>
      {/* 与折叠块并列、不嵌在 <details> 里——原生 <details> 折叠时会隐藏除 <summary> 外的全部子节点，
          这个按钮不该跟着「阅读材料」一起藏起来。 */}
      <button
        type="button"
        className="btn btn-small"
        data-select-group
        onClick={() => onSelectGroup(material.memberQuestionIds)}
      >
        选中整组（{material.memberQuestionIds.length} 题）
      </button>
    </div>
  );
}

function QuestionExpandedDetails({ question }: { question: BankQuestionOut }) {
  const questionAssets = question.assets.filter((asset) => asset.role === "question");
  const answerAssets = question.assets.filter((asset) => asset.role === "answer" && asset.imageUrl);
  const hasAnalysisBlock = Boolean(question.analysis) || answerAssets.length > 0;

  return (
    <div className="question-details">
      {questionAssets.some((asset) => asset.imageUrl) ? (
        <div className="bank-question-assets">
          {questionAssets.map((asset) =>
            asset.imageUrl ? (
              <figure key={asset.id}>
                <img src={asset.imageUrl} alt={asset.label || "题图"} />
                <figcaption>{asset.label || "题图"}</figcaption>
              </figure>
            ) : null,
          )}
        </div>
      ) : null}

      {question.options && question.options.length > 0 ? (
        <div className="bank-options">
          {question.options.map((option) => {
            const optionAssets = question.assets.filter(
              (asset) => asset.role === "option" && asset.optionKey === option.key,
            );
            return (
              <span key={option.key}>
                <b>{option.key}</b>
                <span>
                  <MathText text={option.content} />
                  {optionAssets.map((asset) =>
                    asset.imageUrl ? <img key={asset.id} src={asset.imageUrl} alt={asset.label || "选项图"} /> : null,
                  )}
                </span>
              </span>
            );
          })}
        </div>
      ) : null}

      {question.answer || hasAnalysisBlock ? (
        <div className="answer-preview">
          {question.answer ? (
            <div>
              <b>答案</b>
              <MathText text={question.answer} />
            </div>
          ) : null}
          {hasAnalysisBlock ? (
            <div>
              <b>解析</b>
              {question.analysis ? <MathText text={question.analysis} /> : null}
              {answerAssets.length > 0 ? (
                <div className="bank-question-assets" data-answer-assets>
                  {answerAssets.map((asset) => (
                    <figure key={asset.id}>
                      <img src={asset.imageUrl!} alt={asset.label || "解析图"} />
                      <figcaption>{asset.label || "解析图"}</figcaption>
                    </figure>
                  ))}
                </div>
              ) : null}
            </div>
          ) : null}
        </div>
      ) : null}

      {question.variation ? (
        <p className="variation-note">
          <WandSparkles size={12} /> 变式说明：{question.variation.changeNote || "基于原题生成"}
        </p>
      ) : null}

      {question.variation?.review ? (
        <div className="variation-review-detail">
          <strong>
            {question.variation.review.mode === "multi_agent"
              ? `独立审校${question.variation.review.score !== null ? ` · ${question.variation.review.score} 分` : ""}`
              : "已通过结构与安全规则校验"}
          </strong>
          {question.variation.review.reviewer ? <span>审校：{question.variation.review.reviewer}</span> : null}
          {question.variation.review.issues.length > 0 ? (
            <span>修订记录：{question.variation.review.issues.join("；")}</span>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

export function QuestionCard({
  question,
  selected,
  expanded,
  onToggleSelect,
  onToggleExpand,
  onGenerateVariation,
  onSelectGroup,
  onSetMain,
  onOptOut,
}: QuestionCardProps) {
  const sourceLabel = [
    question.document.year,
    question.document.region,
    question.document.textbook,
    question.document.school,
    question.document.examType,
    question.document.documentName,
  ]
    .filter(Boolean)
    .join(" · ");
  const blockedReason = question.variationBlockedReason;
  const canEdit = question.document.origin === "original" && !question.document.sourceRemoved;

  return (
    <article
      className={`question-card ${selected ? "selected " : ""}${expanded ? "expanded" : ""}`}
      data-question-card={question.id}
    >
      <button
        type="button"
        className="question-check"
        onClick={onToggleSelect}
        aria-label={`${selected ? "取消选择" : "选择"}第 ${question.number} 题`}
      >
        {selected ? <Check size={13} /> : null}
      </button>

      <div className="question-card-main">
        <div className="question-meta">
          <span className="pill gray">{typeLabels[question.type]}</span>
          <span>
            {question.document.grade} · {question.document.subject}
          </span>
          <span className="source-label" title={question.document.documentName}>
            {sourceLabel}
          </span>
          <span className="source-question-number">· 原题号 {question.number}</span>
          <VariationBadges question={question} />
          {question.answerStatus === "missing" ? (
            <span className="pill gray" data-answer-missing>
              无答案
            </span>
          ) : null}
          {question.assets.length > 0 ? (
            <span className="has-image">
              <ImageIcon size={12} /> 含图
            </span>
          ) : null}
          <QuestionTags tags={question.tags} />
        </div>

        {question.material ? <QuestionMaterial material={question.material} onSelectGroup={onSelectGroup} /> : null}

        <button type="button" className="question-stem" onClick={onToggleExpand} aria-expanded={expanded}>
          <span className="question-stem-text">
            <MathText text={stripLeadingQuestionNumber(question.stem)} />
          </span>
        </button>

        {expanded ? <QuestionExpandedDetails question={question} /> : null}

        <CardSourceRow question={question} onSetMain={onSetMain} onOptOut={onOptOut} />
      </div>

      <div className="question-actions">
        <button
          type="button"
          className="row-action"
          disabled={Boolean(blockedReason)}
          title={blockedReason ? VARIATION_BLOCKED_TITLES[blockedReason] : undefined}
          onClick={onGenerateVariation}
        >
          <WandSparkles size={13} /> 生成变式
        </button>
        {blockedReason === "answer_missing" ? (
          <Link className="row-action" to={`/?answerImport=${encodeURIComponent(question.documentId)}`}>
            去补录答案
          </Link>
        ) : null}
        <button type="button" className="row-action expand-action" onClick={onToggleExpand} aria-expanded={expanded}>
          {expanded ? "收起" : "展开"} <ChevronDown size={13} />
        </button>
        {canEdit ? (
          <Link className="row-action" to={reviewRoutePath(question.documentId)}>
            <Pencil size={13} /> 编辑
          </Link>
        ) : null}
      </div>
    </article>
  );
}
