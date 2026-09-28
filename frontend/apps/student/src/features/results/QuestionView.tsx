/**
 * 成绩回顾、错题本、练习三处共用的题目展示件：题号圈（`.st-qmark` + 圈题路径）、题型标签、题干（衬线字）
 * + 共用材料 + 题图 + 选项、学生作答。题干公式走 `MathText`（`$…$` 行内 KaTeX）。
 * 只展示、不取数；样式在 `learning.css`。
 */
import type { components } from "@jianti/api-client";
import { typeLabels, type QuestionType } from "@jianti/domain";
import { BRAND_LOOP_PATH, MathText, hueClass, questionTypeHue } from "@jianti/ui";

import "./learning.css";
import type { ResultKind } from "./resultKind";

type Schemas = components["schemas"];
type Asset = Schemas["StudentAssetOut"];

/** 三种题目出参（剥离的 / 带答案的）共有的展示字段。 */
export interface QuestionLike {
  number: string;
  type: Schemas["QuestionType"];
  stem: string;
  options: Schemas["StudentOptionOut"][];
  assets: Asset[];
  material: Schemas["StudentMaterialOut"] | null;
}

/** 题号外面的圈：做对绿圈、部分天青、没掌握琥珀虚线；`kind` 缺省只显示题号不画圈。 */
export function QMark({ number, kind, draw = false }: { number: string; kind?: ResultKind; draw?: boolean }) {
  return (
    <span className={["st-qmark", kind].filter(Boolean).join(" ")} data-kind={kind ?? "none"}>
      {number}
      {kind ? (
        <svg viewBox="0 0 100 100" aria-hidden="true">
          <path className={draw ? "st-loop draw" : "st-loop"} pathLength={1} d={BRAND_LOOP_PATH} />
        </svg>
      ) : null}
    </span>
  );
}

export function TypeTag({ type }: { type: string }) {
  const label = typeLabels[type as QuestionType] ?? "题目";
  return <span className={`tag ${hueClass(questionTypeHue(type))}`}>{label}</span>;
}

function Images({ assets, className }: { assets: { url: string; width: number | null; height: number | null }[]; className?: string }) {
  if (assets.length === 0) return null;
  return (
    <div className={["sl-images", className].filter(Boolean).join(" ")}>
      {assets.map((asset) => (
        <img key={asset.url} src={asset.url} alt="" loading="lazy" width={asset.width ?? undefined} height={asset.height ?? undefined} />
      ))}
    </div>
  );
}

/** 题干全文（不含选项）：共用材料 → 题干 → 题图。 */
export function QuestionStem({ question, className }: { question: QuestionLike; className?: string }) {
  const stemAssets = question.assets.filter((asset) => asset.role === "question");
  return (
    <div className={["sl-question", className].filter(Boolean).join(" ")}>
      {question.material ? (
        <div className="sl-material">
          {question.material.title ? <b>{question.material.title}</b> : null}
          {question.material.content ? <MathText text={question.material.content} /> : null}
          <Images assets={question.material.assets} />
        </div>
      ) : null}
      <p className="sl-stem">
        <MathText text={question.stem} />
      </p>
      <Images assets={stemAssets} />
    </div>
  );
}

/** 选择题选项的只读列表：`mine` 是学生选的，`correct` 是正确选项（没有就不标）。 */
export function OptionList({ question, mine = [], correct = [] }: { question: QuestionLike; mine?: readonly string[]; correct?: readonly string[] }) {
  if (question.options.length === 0) return null;
  return (
    <ul className="sl-options">
      {question.options.map((option) => {
        const isMine = mine.includes(option.key);
        const isRight = correct.includes(option.key);
        const cls = isRight ? "right" : isMine ? "miss" : "";
        const optionAssets = question.assets.filter((asset) => asset.role === "option" && asset.optionKey === option.key);
        return (
          <li key={option.key} className={cls} data-option={option.key}>
            <span className="sl-key">{option.key}</span>
            <span className="sl-option-text">
              <MathText text={option.content} />
              <Images assets={optionAssets} />
            </span>
            {isMine ? <small className="sl-mine-mark">我选的</small> : null}
          </li>
        );
      })}
    </ul>
  );
}

/** 学生作答（作业结果 `AnswerOut` 或练习本地作答）。什么都没有时显示「没有作答」。 */
export function AnswerView({
  choiceKeys,
  text,
  images = [],
}: {
  choiceKeys?: readonly string[] | null;
  text?: string | null;
  images?: readonly { key?: string; url: string }[];
}) {
  const keys = choiceKeys ?? [];
  const hasText = Boolean(text && text.trim());
  if (keys.length === 0 && !hasText && images.length === 0) return <p className="sl-empty-answer">没有作答</p>;
  return (
    <div className="sl-answer">
      {keys.length > 0 ? <p>{keys.join("、")}</p> : null}
      {hasText ? (
        <p>
          <MathText text={text as string} />
        </p>
      ) : null}
      {images.length > 0 ? (
        <div className="sl-images">
          {images.map((image) => (
            <a key={image.key ?? image.url} href={image.url} target="_blank" rel="noreferrer">
              <img src={image.url} alt="我的作答照片" loading="lazy" />
            </a>
          ))}
        </div>
      ) : null}
    </div>
  );
}

