/**
 * 「今天先复习」叠放卡片（学生端设计稿「错题本」画板的 Stack）：最上面一张可操作，后两张错开露边，刚看过的
 * 那张向左滑出淡掉。「先看下一道」整叠挪一位——每张卡按 key 保持同一个 DOM 节点，只换 `.l0/.l1/.l2/.out`
 * 类名，CSS 只过渡 transform 与 opacity。
 */
import type { Mistake } from "@jianti/api-client";
import { useState } from "react";

import { OptionList, QuestionStem, TypeTag } from "../results/QuestionView";
import { formatDay } from "../results/resultKind";
import { SOURCE_LABEL } from "./labels";

function layerOf(offset: number, length: number): string {
  if (offset <= 2) return `l${offset}`;
  if (length > 1 && offset === length - 1) return "out";
  return "hide";
}

export function ReviewStack({
  items,
  redoPendingKey,
  onRedo,
}: {
  items: Mistake[];
  redoPendingKey: string | null;
  onRedo: (item: Mistake) => void;
}) {
  const [top, setTop] = useState(0);
  const length = items.length;
  const current = length > 0 ? top % length : 0;

  return (
    <section className="sl-card sm-review" aria-label="今天先复习">
      <div className="sm-stack">
        {items.map((item, index) => {
          const offset = (index - current + length) % length;
          const layer = layerOf(offset, length);
          const isTop = offset === 0;
          return (
            <article key={item.questionId} className={`sm-sc ${layer}`} aria-hidden={!isTop} data-stack-layer={layer} inert={!isTop}>
              <div className="sm-meta">
                <TypeTag type={item.question.type} />
                <span className="tag sl-sky">{SOURCE_LABEL[item.source]}</span>
                <small>
                  第 {index + 1} / {length} 道
                </small>
              </div>
              <div className="sm-sc-stem">
                <QuestionStem question={item.question} />
                <OptionList question={item.question} />
              </div>
              <p className="sm-why">
                <b>错过 {item.wrongCount} 次</b>
                <span>最近一次 {formatDay(item.lastWrongAt)}</span>
              </p>
              <div className="sm-acts">
                {item.practicable ? (
                  <button type="button" className="btn btn-act" disabled={redoPendingKey === item.questionId} onClick={() => onRedo(item)}>
                    现在重做
                  </button>
                ) : null}
                {length > 1 ? (
                  <button type="button" className="btn btn-ghost" data-stack-next onClick={() => setTop((value) => value + 1)}>
                    先看下一道
                  </button>
                ) : null}
              </div>
            </article>
          );
        })}
      </div>
      <div className="sm-path">
        <h2>今天先复习这 {length} 道</h2>
        <p>错题不是扣分记录，是你下一步要攻下的地方。每道题连续做对 2 次，就会移到「已掌握」。</p>
        <div className="sm-steps" aria-hidden="true">
          <span className="a">
            <i>错</i>
            <b>进错题本</b>得分不到 60%
          </span>
          <span className="b">
            <i>1</i>
            <b>做对一次</b>还差一次
          </span>
          <span className="c">
            <i>✓</i>
            <b>已掌握</b>连续做对 2 次
          </span>
        </div>
      </div>
    </section>
  );
}
