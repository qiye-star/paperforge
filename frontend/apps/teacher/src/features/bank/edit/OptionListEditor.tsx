/**
 * 09c §7.9：选项编辑（单选 / 多选时）。每行字母圈 + 输入框 + 删除；「＋ 添加选项」最多 8 个；删除后字母按 A~H 重排。
 */
import { X } from "lucide-react";

import { OPTION_KEYS, type QuestionDraft } from "./questionDraft";

type Options = QuestionDraft["options"];

export function OptionListEditor({ options, onChange, labelledBy }: { options: Options; onChange: (options: Options) => void; labelledBy?: string }) {
  const full = options.length >= OPTION_KEYS.length;

  function update(index: number, content: string) {
    onChange(options.map((option, at) => (at === index ? { ...option, content } : option)));
  }

  function remove(index: number) {
    onChange(options.filter((_, at) => at !== index).map((option, at) => ({ ...option, key: OPTION_KEYS[at] ?? option.key })));
  }

  function add() {
    if (full) return;
    onChange([...options, { key: OPTION_KEYS[options.length]!, content: "" }]);
  }

  return (
    <>
      <ol className="opts" aria-labelledby={labelledBy}>
        {options.map((option, index) => (
          <li key={index}>
            <span className="q-no">{option.key}</span>
            <input className="input" aria-label={`选项 ${option.key}`} value={option.content} onChange={(event) => update(index, event.target.value)} />
            <button type="button" className="ui-icon-btn" aria-label={`删除选项 ${option.key}`} onClick={() => remove(index)}>
              <X size={14} aria-hidden="true" />
            </button>
          </li>
        ))}
      </ol>
      <button type="button" className="linkish opts-add" disabled={full} onClick={add}>
        ＋ 添加选项
      </button>
    </>
  );
}
