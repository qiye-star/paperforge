/**
 * 逐题卡片（学生端设计稿「在线作答」画板中间那张卡）：
 *   题头（第 n 题 / N、题型、分值、已标记）→ 共用材料 → 题干（衬线字体栈，`MathText`）→ 题图
 *   → 按题型的作答区：单选（radiogroup，选中 = 字母外圈题一笔）/ 多选（checkbox 组）/
 *     填空（每空一个输入框 + 符号面板 + 实时预览）/ 解答（多行文本 + 符号面板 + 预览）
 *   → 拍照区（`answerMode` 允许时）→ 上一题 / 标记 / 下一题。
 *
 * 公式符号面板用 `insertMathSymbol`（M3：命令后补分隔空格；M4：公式外自动包 `$…$`），按钮 `mousedown` 阻止默认，
 * 焦点与选区留在正在写的输入框里。
 */
import { MATH_SYMBOLS, toggleChoice, typeLabels, insertMathSymbol, type MathSymbol } from "@jianti/domain";
import { BRAND_LOOP_PATH, hueClass, MathText, questionTypeHue } from "@jianti/ui";
import { ChevronLeft, ChevronRight, Flag } from "lucide-react";
import { useLayoutEffect, useRef, useState } from "react";

import {
  blankLabel,
  countBlanks,
  joinBlanks,
  photosAllowed,
  splitBlanks,
  structuredAllowed,
  type AnswerImage,
  type AnswerMode,
  type LocalDraft,
  type SubmissionItem,
} from "./answerModel";
import { PhotoArea, type PhotoAreaProps } from "./PhotoArea";
import { formatScore } from "../assignments/assignmentView";

type ActiveField = { kind: "blank"; index: number } | { kind: "text" };

export interface QuestionCardProps {
  item: SubmissionItem;
  index: number;
  total: number;
  mode: AnswerMode;
  draft: LocalDraft;
  images: readonly AnswerImage[];
  readonly: boolean;
  flagged: boolean;
  submissionId: string;
  onChange: (questionId: string, next: LocalDraft) => void;
  onBlurField: () => void;
  onToggleFlag: () => void;
  onPrev: () => void;
  onNext: () => void;
  onImages: PhotoAreaProps["onImages"];
  onReadonly: PhotoAreaProps["onReadonly"];
  onBusy: PhotoAreaProps["onBusy"];
  onFailed?: PhotoAreaProps["onFailed"];
}

function SymbolPalette({ disabled, onPick }: { disabled: boolean; onPick: (sym: MathSymbol) => void }) {
  return (
    <div className="ans-palette" role="group" aria-label="常用符号">
      <small>点一下，插入到正在写的地方（公式写在 $…$ 里，会自动加上）</small>
      {MATH_SYMBOLS.map((sym) => (
        <button
          key={sym.label}
          type="button"
          className="ans-sym"
          title={sym.group}
          disabled={disabled}
          onMouseDown={(event) => event.preventDefault()}
          onClick={() => onPick(sym)}
        >
          {sym.label}
        </button>
      ))}
    </div>
  );
}

function ChoiceKey({ label, on }: { label: string; on: boolean }) {
  return (
    <span className="ans-key">
      {label}
      {on ? (
        <svg viewBox="0 0 100 100" aria-hidden="true" focusable="false">
          <path className="st-loop draw" d={BRAND_LOOP_PATH} pathLength={1} />
        </svg>
      ) : null}
    </span>
  );
}

export function QuestionCard(props: QuestionCardProps) {
  const { item, index, total, mode, draft, images, readonly, flagged, submissionId } = props;
  const question = item.question;
  const type = question.type;
  const structured = structuredAllowed(mode);
  const blanks = type === "fill" ? countBlanks(question.stem) : 1;
  const blankValues = type === "fill" ? splitBlanks(draft.text, blanks) : [];
  const fieldRefs = useRef(new Map<string, HTMLInputElement | HTMLTextAreaElement>());
  const [active, setActive] = useState<ActiveField>(() => (type === "fill" ? { kind: "blank", index: 0 } : { kind: "text" }));
  const pendingCaret = useRef<{ field: string; caret: number } | null>(null);

  useLayoutEffect(() => {
    const pendingSel = pendingCaret.current;
    if (!pendingSel) return;
    pendingCaret.current = null;
    const element = fieldRefs.current.get(pendingSel.field);
    if (element) {
      element.focus();
      element.setSelectionRange(pendingSel.caret, pendingSel.caret);
    }
  });

  const questionAssets = question.assets.filter((asset) => asset.role === "question");
  const optionAssets = (key: string) => question.assets.filter((asset) => asset.role === "option" && asset.optionKey === key);
  const choiceKeys = draft.choiceKeys;
  const choiceDisabled = readonly || !structured;

  function pick(key: string) {
    if (choiceDisabled || (type !== "single" && type !== "multiple")) return;
    props.onChange(item.questionId, { ...draft, choiceKeys: toggleChoice(type, choiceKeys, key) });
  }

  function setBlank(blankIndex: number, value: string) {
    const next = [...blankValues];
    next[blankIndex] = value;
    props.onChange(item.questionId, { ...draft, text: joinBlanks(next) });
  }

  function insert(sym: MathSymbol) {
    if (readonly) return;
    const fieldKey = active.kind === "blank" ? `blank-${active.index}` : "text";
    const element = fieldRefs.current.get(fieldKey);
    const value = active.kind === "blank" ? blankValues[active.index] ?? "" : draft.text;
    const start = element?.selectionStart ?? value.length;
    const end = element?.selectionEnd ?? value.length;
    const result = insertMathSymbol(value, start, end, sym);
    pendingCaret.current = { field: fieldKey, caret: result.caret };
    if (active.kind === "blank") setBlank(active.index, result.text);
    else props.onChange(item.questionId, { ...draft, text: result.text });
  }

  const register = (key: string) => (element: HTMLInputElement | HTMLTextAreaElement | null) => {
    if (element) fieldRefs.current.set(key, element);
    else fieldRefs.current.delete(key);
  };

  const fillPreview = blankValues.some((value) => value.trim() !== "")
    ? blankValues.map((value, i) => (blanks > 1 ? `${blankLabel(i)} ` : "") + (value.trim() === "" ? "＿" : value)).join("，")
    : "";

  return (
    <article className="card ans-qcard" data-question-card={item.questionId} data-question-type={type}>
      <div className="ans-qhead">
        <span className="ans-qno">第 {index + 1} 题<small> / {total}</small></span>
        <span className={`ans-tag ${hueClass(questionTypeHue(type))}`}>{typeLabels[type]}</span>
        <span className="ans-tag line">{formatScore(item.maxScore)} 分</span>
        <span className="ans-grow" />
        {flagged ? <span className="ans-tag flagged" data-flagged-tag>已标记</span> : null}
      </div>

      {question.material ? (
        <section className="ans-material" aria-label="阅读材料">
          {question.material.title ? <b>{question.material.title}</b> : null}
          {question.material.content ? <p><MathText text={question.material.content} /></p> : null}
          {question.material.assets.map((asset) => (
            <img key={asset.url} src={asset.url} alt="材料配图" width={asset.width ?? undefined} height={asset.height ?? undefined} />
          ))}
        </section>
      ) : null}

      <div className="ans-stem"><MathText text={question.stem} /></div>
      {questionAssets.length > 0 ? (
        <div className="ans-figs">
          {questionAssets.map((asset) => (
            <img key={asset.url} src={asset.url} alt="题目配图" width={asset.width ?? undefined} height={asset.height ?? undefined} />
          ))}
        </div>
      ) : null}

      {type === "single" || type === "multiple" ? (
        <>
          <div
            className="ans-opts"
            role={type === "single" ? "radiogroup" : "group"}
            aria-label={type === "single" ? "选项（单选）" : "选项（多选）"}
          >
            {question.options.map((option) => {
              const on = choiceKeys.includes(option.key);
              return (
                <button
                  key={option.key}
                  type="button"
                  className="ans-opt"
                  role={type === "single" ? "radio" : "checkbox"}
                  aria-checked={on}
                  data-option={option.key}
                  disabled={choiceDisabled}
                  onClick={() => pick(option.key)}
                >
                  <ChoiceKey label={option.key} on={on} />
                  <span className="ans-opt-body">
                    <MathText text={option.content} />
                    {optionAssets(option.key).map((asset) => (
                      <img key={asset.url} src={asset.url} alt={`选项 ${option.key} 配图`} />
                    ))}
                  </span>
                </button>
              );
            })}
          </div>
          {structured ? (
            <p className="ans-hint">
              {type === "single" ? "单选题：再点另一个选项就会换过去。" : "多选题：选出所有正确的选项，可以选多个。"}
            </p>
          ) : null}
        </>
      ) : null}

      {type === "fill" && structured ? (
        <>
          <div className="ans-blanks">
            {blankValues.map((value, blankIndex) => {
              const id = `blank-${item.questionId}-${blankIndex}`;
              return (
                <div key={blankIndex} className="ans-blank">
                  <label htmlFor={id}>{blanks > 1 ? blankLabel(blankIndex) : "答案"}</label>
                  <input
                    id={id}
                    ref={register(`blank-${blankIndex}`)}
                    className="ans-inp"
                    value={value}
                    placeholder="在这里填写"
                    disabled={readonly}
                    data-blank={blankIndex}
                    onFocus={() => setActive({ kind: "blank", index: blankIndex })}
                    onChange={(event) => setBlank(blankIndex, event.target.value)}
                    onBlur={props.onBlurField}
                  />
                </div>
              );
            })}
          </div>
          {readonly ? null : <SymbolPalette disabled={readonly} onPick={insert} />}
          {fillPreview ? (
            <div className="ans-preview" data-preview>
              <small>公式预览</small>
              <MathText text={fillPreview} />
            </div>
          ) : null}
        </>
      ) : null}

      {type === "answer" && structured ? (
        <>
          <label className="ans-ta-label" htmlFor={`ta-${item.questionId}`}>
            写出解题过程（公式写在 $…$ 里；写不方便就拍草稿纸）
          </label>
          <textarea
            id={`ta-${item.questionId}`}
            ref={register("text")}
            className="ans-ta"
            value={draft.text}
            placeholder="解：……"
            disabled={readonly}
            data-answer-text
            onFocus={() => setActive({ kind: "text" })}
            onChange={(event) => props.onChange(item.questionId, { ...draft, text: event.target.value })}
            onBlur={props.onBlurField}
          />
          {readonly ? null : <SymbolPalette disabled={readonly} onPick={insert} />}
          {draft.text.trim() ? (
            <div className="ans-preview" data-preview>
              <small>公式预览</small>
              <MathText text={draft.text} />
            </div>
          ) : null}
        </>
      ) : null}

      {photosAllowed(mode, type) ? (
        <>
          {structured ? null : <p className="ans-hint">这份作业用拍照作答：把这道题写在纸上，拍清楚传上来。</p>}
          <PhotoArea
            submissionId={submissionId}
            questionId={item.questionId}
            images={images}
            disabled={readonly}
            onImages={props.onImages}
            onReadonly={props.onReadonly}
            onBusy={props.onBusy}
            onFailed={props.onFailed}
          />
        </>
      ) : null}

      <div className="ans-qnav">
        <button type="button" className="btn" disabled={index === 0} onClick={props.onPrev}>
          <ChevronLeft size={16} aria-hidden="true" />上一题
        </button>
        <button
          type="button"
          className="btn btn-ghost ans-flagbtn"
          aria-pressed={flagged}
          data-flag-toggle
          onClick={props.onToggleFlag}
        >
          <Flag size={16} aria-hidden="true" />
          {flagged ? "取消标记" : "标记这题"}
        </button>
        <span className="ans-grow" />
        <button type="button" className="btn btn-act" disabled={index >= total - 1} onClick={props.onNext}>
          下一题<ChevronRight size={16} aria-hidden="true" />
        </button>
      </div>
    </article>
  );
}
