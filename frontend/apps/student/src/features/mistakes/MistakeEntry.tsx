/**
 * 错题本里的一条错题（一整行，笔记本式）：左边是序号与「错几次」，右边依次是 题型 / 来源 / 最近一次 → 题目（最大的字）
 * → 选项 → 操作行。题目太长（阅读材料、多张图）时折叠到固定高度，「展开全文」再看全。答案与解析默认收起。
 */
import type { Mistake } from "@jianti/api-client";
import { Collapse, MathText } from "@jianti/ui";
import { Check, Lightbulb, RotateCcw, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";

import { OptionList, QuestionStem, TypeTag } from "../results/QuestionView";
import { formatDay } from "../results/resultKind";
import { SOURCE_LABEL } from "./labels";

export interface MistakeEntryProps {
  item: Mistake;
  /** 列表里的序号（从 1 起）。 */
  index: number;
  redoPending: boolean;
  masterPending: boolean;
  onRedo: () => void;
  onMaster: () => void;
  onRemove: () => void;
}

/** 内容是否比折叠高度高（图片加载完、窗口变化都会重新量）。 */
function useOverflowing(): [React.RefObject<HTMLDivElement | null>, boolean] {
  const ref = useRef<HTMLDivElement | null>(null);
  const [overflowing, setOverflowing] = useState(false);
  useEffect(() => {
    const element = ref.current;
    if (!element) return;
    const measure = () => setOverflowing(element.scrollHeight > element.clientHeight + 4);
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    for (const child of Array.from(element.children)) observer.observe(child);
    return () => observer.disconnect();
  }, []);
  return [ref, overflowing];
}

export function MistakeEntry({ item, index, redoPending, masterPending, onRedo, onMaster, onRemove }: MistakeEntryProps) {
  const [showAnswer, setShowAnswer] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const [bodyRef, overflowing] = useOverflowing();
  const question = item.question;
  const isMastered = Boolean(item.masteredAt);
  const detailId = `mistake-answer-${item.questionId}`;

  return (
    <article className={isMastered ? "sl-card sm-entry is-mastered" : "sl-card sm-entry"} data-mistake={item.questionId}>
      <div className="sm-rail">
        <span className="sm-no">{String(index).padStart(2, "0")}</span>
        {isMastered ? (
          <span className="sm-badge ok">
            <Check size={12} />
            掌握
          </span>
        ) : (
          <span className="sm-badge">错 {item.wrongCount} 次</span>
        )}
      </div>

      <div className="sm-main-col">
        <header className="sm-meta">
          <TypeTag type={question.type} />
          <span className="tag sl-sky">{SOURCE_LABEL[item.source]}</span>
          <span className="sm-when">
            {isMastered ? (
              <span className="sm-done" data-mastered-at>
                {formatDay(item.masteredAt)} 掌握
              </span>
            ) : null}
            <span>最近一次 {formatDay(item.lastWrongAt)}</span>
          </span>
        </header>

        <div ref={bodyRef} className={expanded ? "sm-body is-open" : overflowing ? "sm-body is-clipped" : "sm-body"}>
          <QuestionStem question={question} className="sm-stem" />
          <OptionList question={question} />
        </div>
        {overflowing || expanded ? (
          <button type="button" className="sl-link sm-more" aria-expanded={expanded} onClick={() => setExpanded((value) => !value)}>
            {expanded ? "收起" : "展开全文"}
          </button>
        ) : null}

        <Collapse open={showAnswer} id={detailId}>
          <div className="sm-answer">
            <p>
              <small>正确答案</small>
              {question.answer ? <MathText text={question.answer} /> : <span className="sl-muted">这道题没有标准答案</span>}
            </p>
            {question.analysis ? (
              <div className="sl-explain">
                <Lightbulb size={18} aria-hidden="true" />
                <p>
                  <b>解析</b>
                  <MathText text={question.analysis} />
                </p>
              </div>
            ) : null}
          </div>
        </Collapse>

        <footer className="sm-acts">
          <button
            type="button"
            className="sl-link"
            aria-expanded={showAnswer}
            aria-controls={detailId}
            onClick={() => setShowAnswer((value) => !value)}
          >
            {showAnswer ? "收起答案" : "看答案和解析"}
          </button>
          <span className="sm-grow" />
          {!isMastered && item.practicable ? (
            <button type="button" className="btn btn-sm btn-act" disabled={redoPending} data-redo onClick={onRedo}>
              <RotateCcw size={14} aria-hidden="true" />
              重做
            </button>
          ) : null}
          {!isMastered ? (
            <button type="button" className="btn btn-sm" disabled={masterPending} data-master onClick={onMaster}>
              标记已掌握
            </button>
          ) : null}
          <button type="button" className="sm-icon-btn" aria-label="从错题本移出" title="从错题本移出" data-remove onClick={onRemove}>
            <X size={16} aria-hidden="true" />
          </button>
        </footer>
      </div>
    </article>
  );
}
