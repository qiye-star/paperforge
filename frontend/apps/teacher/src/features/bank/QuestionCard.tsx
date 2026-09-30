/**
 * 题库的一张题卡 —— docs/rebuild/11 Task 14、旧 `components/QuestionBank.tsx` 的 `.question-card` 一节拆出来，
 * 叠加 10f 的合并显示（来源行）与本阶段新增的「无答案」标记、材料折叠、变式入口置灰。
 *
 * props-in / callbacks-out：不取数、不认识 `@jianti/api-client` 的 hook——「设为主版本」「拆开」这两个动作
 * 只经 `onSetMain(questionId)`/`onOptOut(questionId)` 回调交给容器（`BankPage`，Task 12）落库；确认框（09c 起是
 * 应用内 `ConfirmDialog`，经 `useConfirm`）在这里发起（拆开没有撤销端点，确认文案照抄审核台
 * `ReviewPage.tsx::optOutMergeNow`），确认后才调用回调。
 *
 * 09c §7.6：元信息一行（题型类别色 · 年级 · 学科 · 卷面信息 · 徽标），文档名不再在元信息里重复（来源行已有）；
 * 知识点小标签挪进来源行；来源链接改成按钮 → `onOpenSource`（T11 接到编辑面板 + 原卷对照）；「编辑」所有题都有
 * → `onEdit`；勾选框是 `Checkbox`；详情区走 `Collapse`。
 *
 * 「来源行」（10f §七、决策 43）：`sources[0]` 是主版本（服务端 `load_provenance` 保证），卡片底部始终显示它的
 * `formatQuestionSource`；在合并组里（`merge` 非空）时这一行也带「拆开」（同审核台 `MergeNotice`「本题是主版本」
 * 分支——没有「设为主版本」，它已经是了，但「拆开」照给，后端 `optOutQuestionMerge` 对主版本一样生效）。`sources`
 * 还有其余来源时折叠成「另见 N 份」，展开才看得到；这几行非主版本给「设为主版本」、每条都给「拆开」。变式采用时
 * 合成的文档（来源的 `origin === "generated"`）没有审核台，不给链接，只是纯文字；它的来源行由 `formatQuestionSource`
 * 写成「变式 · 源自《2021答案》第 11 题」+ 采用时间（没有「原卷已移除」，界面不出现「AI」）。
 */
import { useState } from "react";
import { Link } from "react-router";
import {
  Check,
  ChevronDown,
  ImageIcon,
  Pencil,
  CopyPlus,
  Share2,
  Undo2,
} from "lucide-react";
import { AnimatedItem, Checkbox, Collapse, MathText, hueClass, questionTypeHue, useConfirm } from "@jianti/ui";
import { formatQuestionSource, formatVariationSource, typeLabels } from "@jianti/domain";

import type { components } from "@jianti/api-client";
import { OriginBadge } from "./OriginBadge";
import { stripLeadingQuestionNumber } from "./questionText";

export type BankQuestionOut = components["schemas"]["BankQuestionOut"];
type QuestionSourceOut = components["schemas"]["QuestionSourceOut"];

export interface QuestionCardProps {
  question: BankQuestionOut;
  /** 在当前页里的位置（给 `AnimatedItem` 错峰）。 */
  index: number;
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
   * 「拆开」，主版本那一行（在组里时）与「其余来源」的每一条都有，先确认再调用（没有撤销端点）；
   * 参数是被拆开那条来源的 `questionId`（可能是本卡片自己的 id，也可能是另一条来源的）。
   */
  onOptOut: (questionId: string) => void;
  /** 「编辑」——所有题都有（含变式题与原卷已移除的题），参数是本卡片的 id。 */
  onEdit: (questionId: string) => void;
  /** 点来源链接：本卡片 id + 被点的那条来源的 `questionId`（T11 打开编辑面板 + 原卷对照）。 */
  onOpenSource: (questionId: string, sourceQuestionId: string) => void;
  /**
   * 「共享到校本库」（私人题，14 D4）：传了才显示；参数是本卡片 id。确认框与请求都在页面。
   */
  onShare?: (questionId: string) => void;
  /** 「取消共享」（校本题）：只在页面确定这张卡片是自己的（「我的」范围）时才传。 */
  onUnshare?: (questionId: string) => void;
  /** 共享 / 取消共享请求在路上：两个按钮禁用防连点。 */
  sharePending?: boolean;
  /** 刚在编辑面板里保存过：卡片轻闪一下（`.flash`）。 */
  flash?: boolean;
}

const VARIATION_BLOCKED_TITLES: Record<NonNullable<BankQuestionOut["variationBlockedReason"]>, string> = {
  not_approved: "复核后可生成",
  needs_review: "复核后可生成",
  is_variation: "已是变式",
  answer_missing: "本题暂无答案，无法生成变式。可先通过答案补录补齐",
};

/** 拆开没有撤销入口——确认文案照抄审核台 `ReviewPage.tsx::optOutMergeNow` 的「已在组里」分支。 */
export const OPT_OUT_CONFIRM_TITLE = "拆开合并卡片";
export const OPT_OUT_CONFIRM_MESSAGE = "把这道题从题库的合并卡片里拆出来？它会单独成卡，以后也不再自动合并（不能撤销）。";

/** 变式采用时合成的文档没有审核台：这样的来源不给链接，只显示文字。 */
function sourceIsLinkable(source: QuestionSourceOut): boolean {
  return source.origin !== "generated";
}

function SourceLabel({
  source,
  question,
  onOpenSource,
}: {
  source: QuestionSourceOut;
  question: BankQuestionOut;
  onOpenSource: (questionId: string, sourceQuestionId: string) => void;
}) {
  if (!sourceIsLinkable(source)) {
    // 变式采用时合成的文档：没有审核台，纯文字。父题出处还在时写 `formatQuestionSource` 的「由《…》…第 N 题生成」
    // （11 阶段验收修复）；父题已删除时退回 09c §7.7 的「变式 · 源自《…》」（不写节名与「原卷已移除」）。
    return (
      <span className="src-text" data-question-source-link={source.questionId}>
        {source.generatedFrom ? formatQuestionSource(source).title : formatVariationSource(source.documentName)}
      </span>
    );
  }
  return (
    <button
      type="button"
      className="src-link"
      data-question-source-link={source.questionId}
      onClick={() => onOpenSource(question.id, source.questionId)}
    >
      {formatQuestionSource(source).title}
    </button>
  );
}

function CardSourceRow({
  question,
  readOnly,
  onSetMain,
  onOptOut,
  onOpenSource,
}: {
  question: BankQuestionOut;
  readOnly: boolean;
  onSetMain: (questionId: string) => void;
  onOptOut: (questionId: string) => void;
  onOpenSource: (questionId: string, sourceQuestionId: string) => void;
}) {
  const confirm = useConfirm();
  const [expanded, setExpanded] = useState(false);
  const sources = question.sources ?? [];
  const main = sources[0];
  if (!main) return null;
  const others = sources.slice(1);
  const { detail } = formatQuestionSource(main);
  const mainQuestionId = question.merge?.mainQuestionId;

  async function confirmOptOut(questionId: string) {
    if (await confirm({ title: OPT_OUT_CONFIRM_TITLE, message: OPT_OUT_CONFIRM_MESSAGE, confirmLabel: "拆开" })) {
      onOptOut(questionId);
    }
  }

  return (
    <div className="question-source-block">
      <div className="question-source-row" data-question-source-main={main.questionId}>
        <SourceLabel source={main} question={question} onOpenSource={onOpenSource} />
        <small className="src-time">{detail}</small>
        <QuestionTags tags={question.tags} />
        {others.length > 0 ? (
          <button
            type="button"
            className="linkish src-toggle"
            data-question-source-toggle
            onClick={() => setExpanded((value) => !value)}
            aria-expanded={expanded}
          >
            另见 {others.length} 份
          </button>
        ) : null}
        {/* 主版本这一行本身就在组里（`merge` 非空）时也能拆开——同 10f 审核台 MergeNotice「本题是主版本」
            分支：没有「设为主版本」（它已经是），但「拆开」照给，否则教师永远没法把当前显示的这一份从
            合并卡片里拆出来（后端 optOutQuestionMerge 对主版本同样生效）。 */}
        {question.merge && !readOnly ? (
          <button
            type="button"
            className="linkish src-optout"
            data-source-optout={main.questionId}
            onClick={() => void confirmOptOut(main.questionId)}
          >
            拆开
          </button>
        ) : null}
        {question.merge?.answersDisagree ? (
          <em className="merge-notice-warning" data-source-answers-disagree>
            各来源答案不一致
          </em>
        ) : null}
      </div>
      {others.length > 0 ? (
        <Collapse open={expanded} className="question-source-others-wrap">
          <ul className="question-source-others" data-question-source-others>
            {others.map((source) => (
              <li key={source.questionId} data-question-source-other={source.questionId}>
                <SourceLabel source={source} question={question} onOpenSource={onOpenSource} />
                <small>{formatQuestionSource(source).detail}</small>
                {!readOnly && source.questionId !== mainQuestionId ? (
                  <button
                    type="button"
                    className="btn btn-ghost btn-sm"
                    data-source-set-main={source.questionId}
                    onClick={() => onSetMain(source.questionId)}
                  >
                    设为主版本
                  </button>
                ) : null}
                {readOnly ? null : (
                  <button
                    type="button"
                    className="btn btn-ghost btn-sm"
                    data-source-optout={source.questionId}
                    onClick={() => void confirmOptOut(source.questionId)}
                  >
                    拆开
                  </button>
                )}
              </li>
            ))}
          </ul>
        </Collapse>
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
          变式题
        </span>
      ) : null}
      {review && review.mode === "multi_agent" ? (
        <span className={`variation-review-badge ${review.status}`}>
          <Check size={12} /> {review.status === "revised" ? "审校后修订" : "独立审校"}
        </span>
      ) : null}
      {review && review.mode === "rules" ? (
        <span className="variation-review-badge rules">
          <Check size={12} /> 规则校验
        </span>
      ) : null}
    </>
  );
}

function QuestionTags({ tags }: { tags: BankQuestionOut["tags"] }) {
  const list = tags ?? [];
  const shown = list.slice(0, 3);
  const rest = list.length - shown.length;
  if (list.length === 0) return null;
  return (
    <span className="question-tags">
      {shown.map((tag) =>
        tag.source === "ai" ? (
          <span className="question-tag auto" key={tag.id} data-tag-source={tag.source} title="自动标签：审核时可以确认或去掉">
            {tag.name}
          </span>
        ) : (
          <span className="question-tag" key={tag.id} data-tag-source={tag.source}>
            {tag.name}
          </span>
        ),
      )}
      {rest > 0 ? <span className="question-tag">+{rest}</span> : null}
    </span>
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
          变式说明：{question.variation.changeNote || "基于原题生成"}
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
  index,
  selected,
  expanded,
  onToggleSelect,
  onToggleExpand,
  onGenerateVariation,
  onSelectGroup,
  onSetMain,
  onOptOut,
  onEdit,
  onOpenSource,
  onShare,
  onUnshare,
  sharePending = false,
  flash = false,
}: QuestionCardProps) {
  // 平台公共题在题库里只读：不给编辑、拆开 / 设为主版本、变式（公共题不属于本校，服务端也不接受这些写操作）；仍可勾选、加入试卷。
  const readOnly = question.visibility === "public";
  // 变式题住在合成文档里：题号（合成文档里的序号）不是原题的，不写「原题号」，出处交给底部来源行（「由《2021答案》
  // 数学部分第 11 题生成」）；年份 / 地区 / 教材 / 学校 / 考试类型是从原卷继承的，照常显示。文档名不在元信息里（09c §7.6）。
  const generated = question.document.origin === "generated";
  const paperMeta = [
    question.document.year,
    question.document.region,
    question.document.textbook,
    question.document.school,
    question.document.examType,
  ]
    .filter(Boolean)
    .join(" · ");
  const blockedReason = question.variationBlockedReason;

  return (
    <AnimatedItem
      as="article"
      index={index}
      className={`question-card ${selected ? "selected " : ""}${expanded ? "expanded" : ""}${flash ? " flash" : ""}`}
      data-question-card={question.id}
    >
      <Checkbox
        className="question-check"
        checked={selected}
        onChange={onToggleSelect}
        ariaLabel={`${selected ? "取消选择" : "选择"}第 ${question.number} 题`}
      />

      <div className="question-card-main">
        <div className="question-meta">
          <span className={`q-type ${hueClass(questionTypeHue(question.type))}`}>{typeLabels[question.type]}</span>
          <span>
            {question.document.grade} · {question.document.subject}
          </span>
          {paperMeta ? (
            <>
              <i className="sep" aria-hidden="true" />
              <span className="paper-meta">{paperMeta}</span>
            </>
          ) : null}
          {generated ? null : <span className="source-question-number">· 原题号 {question.number}</span>}
          <span className="badges">
            <OriginBadge visibility={question.visibility} />
            <VariationBadges question={question} />
            {question.answerStatus === "missing" ? (
              <span className="tag attention" data-answer-missing>
                无答案
              </span>
            ) : null}
            {question.assets.length > 0 ? (
              <span className="has-image">
                <ImageIcon size={12} aria-hidden="true" /> 含图
              </span>
            ) : null}
          </span>
        </div>

        {question.material ? <QuestionMaterial material={question.material} onSelectGroup={onSelectGroup} /> : null}

        <button type="button" className="question-stem" onClick={onToggleExpand} aria-expanded={expanded}>
          <span className="question-stem-text">
            <MathText text={stripLeadingQuestionNumber(question.stem)} />
          </span>
        </button>

        <Collapse open={expanded}>
          <QuestionExpandedDetails question={question} />
        </Collapse>

        <CardSourceRow
          question={question}
          readOnly={readOnly}
          onSetMain={onSetMain}
          onOptOut={onOptOut}
          onOpenSource={onOpenSource}
        />
      </div>

      <div className="question-actions">
        <button
          type="button"
          className="row-action"
          disabled={Boolean(blockedReason) || readOnly}
          title={readOnly ? "公共题库的题目暂不能生成变式" : blockedReason ? VARIATION_BLOCKED_TITLES[blockedReason] : undefined}
          onClick={onGenerateVariation}
        >
          <CopyPlus size={13} /> 生成变式
        </button>
        {blockedReason === "answer_missing" && !readOnly ? (
          <Link className="row-action" to={`/?answerImport=${encodeURIComponent(question.documentId)}`}>
            去补录答案
          </Link>
        ) : null}
        {readOnly ? null : (
          <button type="button" className="row-action edit-action" onClick={() => onEdit(question.id)}>
            <Pencil size={13} /> 编辑
          </button>
        )}
        {question.visibility === "private" && onShare ? (
          <button type="button" className="row-action" data-share-action disabled={sharePending} onClick={() => onShare(question.id)}>
            <Share2 size={13} /> 共享到校本库
          </button>
        ) : null}
        {question.visibility === "school" && onUnshare ? (
          <button type="button" className="row-action" data-unshare-action disabled={sharePending} onClick={() => onUnshare(question.id)}>
            <Undo2 size={13} /> 取消共享
          </button>
        ) : null}
        <button type="button" className="row-action expand-action" onClick={onToggleExpand} aria-expanded={expanded}>
          {expanded ? "收起" : "展开"} <ChevronDown size={13} className="chev" />
        </button>
      </div>
    </AnimatedItem>
  );
}
