/**
 * 卷面纯组件（docs/rebuild/12 Task 10）：只画 `PaperSheetModel`，不取数、无副作用。
 *
 * 结构照搬旧系统 `components/PaperPrintable.tsx:69-122`（类名与 DOM 层级一致，样式在 `@jianti/ui` 的
 * `paper-sheet.css`）。与旧版的差别：
 * - `<style>` 用 `printPageRule`（R14：`@page` 留边 + 页码），**不印页脚**（旧品牌文字，决策 43）、**不印来源**；
 * - 板块标题与分值说明、题号都由模型生成（R5/R6）；
 * - 图片选项走 `.paper-option-images` 网格（R13），共用材料块只印一次（学生卷只印正文 + 材料图、不印标题；解析卷只印标题，D2）；
 * - 学生卷的答案由模型剥掉（R12 第二道闸），这里只画模型给的 `answer`；
 * - 可选 `selection`（R24）：组卷预览里点选题块、选中时块内渲染浮动工具条（`no-print`）；打印页与缩略图不传。
 */
import { useMemo, type CSSProperties, type KeyboardEvent, type ReactNode } from "react";
import {
  formatScore,
  paperSheetClassNames,
  paperStyleVars,
  printPageRule,
  type PaperSheetModel,
  type SheetAsset,
  type SheetBlock,
  type SheetMaterialInput,
  type SheetOptions,
  type SheetQuestion,
} from "@jianti/domain";
import { MathText } from "@jianti/ui";

export type PaperSheetSelection = {
  selectedQuestionId: string | null;
  onSelect(id: string): void;
  renderToolbar(id: string): ReactNode;
};

export type PaperSheetProps = {
  model: PaperSheetModel;
  selection?: PaperSheetSelection;
};

/** R24：解答题作答区高度（旧版 `settings.answerSpaces[id] ?? 180`，本阶段不可调）。 */
const ANSWER_SPACE_HEIGHT = 180;

type FigureAsset = Pick<SheetAsset, "id" | "url" | "width" | "height">;

function Figure({ asset, caption }: { asset: FigureAsset; caption: string }) {
  if (!asset.url) return null;
  return (
    <figure className="paper-asset-stage">
      <div>
        <img src={asset.url} width={asset.width ?? undefined} height={asset.height ?? undefined} alt={caption} />
        <figcaption>{caption}</figcaption>
      </div>
    </figure>
  );
}

function OptionList({ options }: { options: SheetOptions }) {
  if (options.mode === "none") return null;
  if (options.mode === "text") {
    return (
      <div className="paper-options">
        {options.options.map((option) => (
          <span key={option.key}>
            <b>{option.key}.</b> <MathText text={option.content} />
          </span>
        ))}
      </div>
    );
  }
  const gridStyle = {
    "--option-image-columns": String(options.columns),
    "--option-image-aspect-ratio": `1 / ${options.aspect}`,
  } as CSSProperties;
  return (
    <div className="paper-option-images" style={gridStyle}>
      {/* 非字母键的额外格（`buildOptionGrid` M-1）可能重复或为空串——React key 用位置，空键不画「.」标签。 */}
      {options.cells.map((cell, index) => (
        <div className="paper-option-image" key={`${index}:${cell.key}`}>
          <div className="frame">
            {cell.asset?.url ? <img src={cell.asset.url} alt={cell.key ? `选项 ${cell.key}` : "选项图"} /> : null}
          </div>
          <span className="caption">
            {cell.key ? <b>{cell.key}.</b> : null}
            {cell.caption ? (
              <>
                {" "}
                <MathText text={cell.caption} />
              </>
            ) : null}
          </span>
        </div>
      ))}
    </div>
  );
}

/** 学生卷只印正文 + 材料图；解析卷只印标题「阅读材料（第 x～y 题）」（D2，模型已把正文与图置空）。 */
function MaterialBlock({
  variant,
  heading,
  content,
  assets,
}: {
  variant: PaperSheetModel["variant"];
  heading: string;
  content: string | null;
  assets: SheetMaterialInput["assets"];
}) {
  return (
    <section className="paper-material">
      {variant === "answers" && <div className="paper-material-heading">{heading}</div>}
      {content ? <MathText text={content} /> : null}
      {assets.map((asset) => (
        <Figure key={asset.id} asset={asset} caption={asset.label || "材料图"} />
      ))}
    </section>
  );
}

function QuestionBlock({
  question,
  scoreStyle,
  selection,
}: {
  question: SheetQuestion;
  scoreStyle: PaperSheetModel["style"]["scoreStyle"];
  selection?: PaperSheetSelection;
}) {
  const { questionId, number, score } = question;
  const selected = selection !== undefined && selection.selectedQuestionId === questionId;
  const scoreText = `（${formatScore(score)} 分）`;

  const interactive = selection
    ? {
        role: "button",
        tabIndex: 0,
        "aria-pressed": selected,
        onClick: () => selection.onSelect(questionId),
        onKeyDown: (event: KeyboardEvent<HTMLElement>) => {
          if (event.target !== event.currentTarget) return;
          if (event.key === "Enter" || event.key === " ") {
            event.preventDefault();
            selection.onSelect(questionId);
          }
        },
      }
    : {};

  return (
    <section className={`paper-question${selected ? " is-selected" : ""}`} {...interactive}>
      <div className="paper-question-line">
        <b>{question.numberLabel}</b>
        <div className="paper-question-stem">
          <MathText text={question.stem} />
          {question.showFillBlank && <span className="paper-fill-blank" aria-label="答题空格" />}
          {score > 0 && scoreStyle === "inline" && <span className="paper-question-score inline">{scoreText}</span>}
        </div>
        {score > 0 && scoreStyle === "right" && <span className="paper-question-score">{scoreText}</span>}
      </div>
      {question.stemAssets.map((asset) => (
        <Figure key={asset.id} asset={asset} caption={`第 ${number} 题的图片`} />
      ))}
      <OptionList options={question.options} />
      {question.answerSpace && <div className="answer-space" style={{ height: ANSWER_SPACE_HEIGHT }} />}
      {question.answer && (
        <div className="paper-answer printable-answer">
          <strong>答案：</strong>
          <MathText text={question.answer.text} />
          <br />
          <strong>解析：</strong>
          <MathText text={question.answer.analysis} />
          {question.answer.assets.map((asset) => (
            <Figure key={asset.id} asset={asset} caption={asset.label || `第 ${number} 题答案图`} />
          ))}
        </div>
      )}
      {selected && (
        // 工具条里的点击不再冒泡成「选中本题」（按钮可能刚把本题移出试卷）。
        <div className="no-print" onClick={(event) => event.stopPropagation()}>
          {selection.renderToolbar(questionId)}
        </div>
      )}
    </section>
  );
}

function Block({
  variant,
  block,
  scoreStyle,
  selection,
}: {
  variant: PaperSheetModel["variant"];
  block: SheetBlock;
  scoreStyle: PaperSheetModel["style"]["scoreStyle"];
  selection?: PaperSheetSelection;
}) {
  if (block.kind === "material") {
    return <MaterialBlock variant={variant} heading={block.heading} content={block.content} assets={block.assets} />;
  }
  return <QuestionBlock question={block.question} scoreStyle={scoreStyle} selection={selection} />;
}

export function PaperSheet({ model, selection }: PaperSheetProps) {
  const { style } = model;
  const sheetStyle = useMemo(() => paperStyleVars(style) as CSSProperties, [style]);
  const pageRule = useMemo(() => printPageRule(style), [style]);
  const className = useMemo(() => paperSheetClassNames(style, model.compact), [style, model.compact]);

  return (
    <>
      <style>{pageRule}</style>
      <article className={className} style={sheetStyle}>
        {style.showBindingLine && (
          <aside className="paper-binding-line">
            <span>{style.bindingText}</span>
          </aside>
        )}
        <header className="paper-document-header">
          {style.headerStyle === "exam" && style.headerLabel && <div className="paper-exam-label">{style.headerLabel}</div>}
          <h1>{model.title}</h1>
          {model.subtitle && <p>{model.subtitle}</p>}
          {style.headerStyle !== "none" && model.infoFields.length > 0 && (
            <div className="paper-candidate-info">
              {model.infoFields.map((field) => (
                <span key={field}>{field}：____________</span>
              ))}
            </div>
          )}
        </header>
        {model.notice.trim() && style.noticeStyle !== "hidden" && (
          <section className="paper-notice">
            <strong>注意事项</strong>
            {model.notice.split("\n").map((line, index) => (
              <p key={`${index}-${line}`}>{line}</p>
            ))}
          </section>
        )}
        <div className="paper-section-list">
          {model.sections.map((section) => (
            <section className="paper-section" key={section.id}>
              <div className="paper-section-heading">
                <h2>{section.heading}</h2>
                <span>{section.detail}</span>
              </div>
              {section.blocks.map((block) => (
                <Block
                  key={block.kind === "material" ? `material-${block.materialId}` : block.question.questionId}
                  variant={model.variant}
                  block={block}
                  scoreStyle={style.scoreStyle}
                  selection={selection}
                />
              ))}
            </section>
          ))}
        </div>
        {model.questionCount === 0 && (
          <section className="empty-state">
            <h2>空白试卷</h2>
            <p>这份试卷还没有题目。</p>
          </section>
        )}
      </article>
    </>
  );
}
