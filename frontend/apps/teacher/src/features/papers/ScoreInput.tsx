/**
 * 分值输入框（已选题列表与预览浮动工具条共用）：`step=0.5 min=0 max=100`，合法才 `onCommit`，
 * 非法（空、越界、不是 0.5 的倍数）只标红不派发（全局约束：0 ≤ score ≤ 100，步长 0.5）。
 *
 * 输入框自己持有文字：非法值要能留在框里让教师改，而不是被受控值立刻弹回去；外部分值变了
 * （工具条改了、换板块按 R4 重算）时文字跟上。
 */
import { useState } from "react";
import { formatScore } from "@jianti/domain";

import { parseScore } from "./builderModel";

export function ScoreInput({
  value,
  onCommit,
  label = "分值",
  className,
}: {
  value: number;
  onCommit: (score: number) => void;
  label?: string;
  className?: string;
}) {
  const [text, setText] = useState(formatScore(value));
  const [synced, setSynced] = useState(value);
  if (synced !== value) {
    setSynced(value);
    setText(formatScore(value));
  }
  const invalid = parseScore(text) === null;

  return (
    <input
      className={`pb-score-input${invalid ? " is-invalid" : ""}${className ? ` ${className}` : ""}`}
      type="number"
      inputMode="decimal"
      step={0.5}
      min={0}
      max={100}
      aria-label={label}
      aria-invalid={invalid}
      value={text}
      onClick={(event) => event.stopPropagation()}
      onChange={(event) => {
        const next = event.target.value;
        setText(next);
        const score = parseScore(next);
        if (score !== null && score !== value) onCommit(score);
      }}
    />
  );
}
