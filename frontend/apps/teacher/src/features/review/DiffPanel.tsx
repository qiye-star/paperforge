/**
 * 双路差异面板 —— docs/plan/10 §3.5、docs/rebuild/10 §2.4b。
 *
 * 每道 `conflict` 题有一组服务端产出的 `fieldDiff`（`[文字层]` 与 `[视觉]` 两路在同一个字段上
 * 给出了不同的值，外加相似度）。本面板：
 *
 * 1. **未处理的差异一行一个**：并排展示两路的值 + 相似度，教师逐字段择一
 *    （`用文字层`/`用视觉`/`手工修正`）→ dispatch `RESOLVE_CONFLICT_FIELD`。全部处理完，
 *    reducer 会把该题的 `consistency` 重算为 `both_agree`（本组件只 dispatch，不自算）。
 * 2. **已处理的差异折叠进 `已判定` disclosure**（`<details>`）。注意服务端**只在两路不一致时**
 *    才发 `FieldDiff`（`crossvalidate.py`），所以这里装的是**教师已裁决**的条目，不是「服务端
 *    已一致的字段」——标签因此写「已判定」而非「一致」。
 * 3. **批量采纳**：`采纳全部文字层`/`采纳全部视觉` 需要二次确认，确认后 dispatch 一次
 *    `ADOPT_ALL`。确认文案与派发逻辑在 `./adoptAll.ts` 的 `confirmAdoptAll` 里——与顶部
 *    `ReviewStatusBar` 的批量按钮**共用同一份**，避免两个入口各写一句会漂移的文案。
 *    **这里绝不发起任何网络请求**——`ADOPT_ALL` 之后一次可能牵动几百道题，
 *    逐题串行 PATCH 会打爆请求数；批量落库（`POST /questions/batch-update`）是保存编排
 *    （Task 18）的职责，本组件只改 reducer 状态。**不要在这里逐题发请求。**
 *
 * props-in / callbacks-out：吃一个 `question` 与 `dispatch`，不建 Context（T18 负责接线）。
 *
 * **可收起**（docs/rebuild/10d §二.5「差异面板只在冲突题上默认展开」）：`defaultExpanded` 是挂载时的
 * 初值（缺省展开，组件单测与旧调用点不变）。容器按 `consistency === "conflict"` 传，并用
 * `key={question.id}` 让每道题重新挂载——开合不跨题记忆；同一道题里裁决完（降为 `both_agree`）也
 * 不会把教师正看着的面板突然收起来。收起时只留标题行（带未处理条数）与「展开」按钮。
 */

import { useState, type Dispatch } from "react";
import { AlertTriangle, Check, ChevronDown, ChevronRight } from "lucide-react";
import { Collapse, useConfirm } from "@jianti/ui";

import {
  unresolvedFieldDiffs,
  type ConflictResolution,
  type ReviewAction,
  type ReviewQuestion,
} from "./reviewMachine";
import { confirmAdoptAll } from "./adoptAll";

export interface DiffPanelProps {
  question: ReviewQuestion;
  dispatch: Dispatch<ReviewAction>;
  /** 挂载时是否展开（缺省 `true`）。容器只对冲突题传 `true`。 */
  defaultExpanded?: boolean;
}

/** 服务端 `fieldDiff[].field` 的中文标签；未知字段原样回显（不吞掉新维度）。 */
const FIELD_LABELS: Record<string, string> = {
  stem: "题干",
  answer: "答案",
  analysis: "解析",
  number: "题号",
  score: "分值",
  options: "选项",
  images: "图片",
  option_count: "选项数",
  existence: "是否存在",
  section_label: "分节",
};

function fieldLabel(field: string): string {
  return FIELD_LABELS[field] ?? field;
}

/**
 * 把两路值渲染成可读文本：`null` → "—"，空串 → "（空）"，选项数组 → "A. 内容"。
 *
 * 选项数组的元素形状以**服务端实际序列化结果**为准：`crossvalidate.py` 的
 * `_compare_fields` 把 `options` 差异写成 `tuple((o.key, o.content) for o …)`，经 JSON 就是
 * `[["A","1"], ["B","2"]]` —— **`[key, content]` 二元组**，不是 `{key, content}` 对象。
 * 早先这里只认对象，真实二元组一路落到「递归再 join」，渲染成 `A  1  B  2`，
 * 文档里的「A. 内容」是死代码（本任务的修复项）。
 */
function formatArrayItem(item: unknown): string {
  if (Array.isArray(item) && item.length === 2) {
    const [key, content] = item as [unknown, unknown];
    return `${String(key)}. ${content == null ? "" : String(content)}`;
  }
  return formatValue(item);
}

function formatValue(value: unknown): string {
  if (value === null || value === undefined) return "—";
  if (typeof value === "string") return value.trim() === "" ? "（空）" : value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  if (Array.isArray(value)) return value.map(formatArrayItem).join("  ");
  return JSON.stringify(value);
}

export function DiffPanel({ question, dispatch, defaultExpanded = true }: DiffPanelProps) {
  const unresolved = unresolvedFieldDiffs(question);
  const resolved = question.fieldDiffs.filter((entry) => entry.resolution !== null);
  /** 手工修正：当前打开了哪一行的输入框，以及输入中的草稿。 */
  const [manualField, setManualField] = useState<string | null>(null);
  const [manualDraft, setManualDraft] = useState("");
  const [expanded, setExpanded] = useState(defaultExpanded);
  const confirm = useConfirm();

  const resolve = (field: string, resolution: ConflictResolution, value?: unknown) => {
    dispatch({ type: "RESOLVE_CONFLICT_FIELD", questionId: question.id, field, resolution, value });
  };

  return (
    <section
      className={`diff-panel${expanded ? "" : " collapsed"}`}
      aria-label="双路差异"
      data-diff-expanded={expanded}
    >
      <header className="diff-panel-head">
        <button
          type="button"
          className="diff-toggle"
          aria-expanded={expanded}
          data-diff-toggle
          onClick={() => setExpanded((value) => !value)}
        >
          {expanded ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
          <AlertTriangle size={12} /> 双路差异
          <small>{unresolved.length > 0 ? `${unresolved.length} 处待处理` : "已全部处理"}</small>
        </button>
        {expanded ? (
          <div className="diff-batch">
            <button type="button" data-diff-batch="text" onClick={() => void confirmAdoptAll(dispatch, "text", confirm)}>
              采纳全部文字层
            </button>
            <button
              type="button"
              data-diff-batch="vision"
              onClick={() => void confirmAdoptAll(dispatch, "vision", confirm)}
            >
              采纳全部视觉
            </button>
          </div>
        ) : null}
      </header>

      {/* 09c §9.1：收起展开走 Collapse（收起后卸载，与原来 `expanded ? … : null` 一致）。 */}
      <Collapse open={expanded}>
        {unresolved.length === 0 ? (
          <p className="diff-empty">
            {question.fieldDiffs.length === 0 ? "本题无字段差异。" : "全部差异字段已处理。"}
          </p>
        ) : (
          <div className="diff-rows">
            {unresolved.map((entry) => (
              <div className="diff-row" key={entry.field} data-field={entry.field}>
                <div className="diff-row-head">
                  <strong>{fieldLabel(entry.field)}</strong>
                  {/* 10d §五：服务端判的「可疑纠正」——只标注，不替教师做决定。 */}
                  {entry.suspicious ? (
                    <span
                      className="diff-suspicious"
                      data-diff-suspicious
                      title="视觉的纠正与文字层差得太远，或出现了文字层没有的数字/选项字母，请对照原卷"
                    >
                      可疑纠正
                    </span>
                  ) : null}
                  {entry.similarity != null ? (
                    <span className="diff-similarity">相似度 {entry.similarity.toFixed(2)}</span>
                  ) : null}
                </div>

                <div className="diff-values">
                  <div className="diff-value diff-value-text">
                    <b>文字层</b>
                    <span>{formatValue(entry.textValue)}</span>
                  </div>
                  <div className="diff-value diff-value-vision">
                    <b>视觉</b>
                    <span>{formatValue(entry.visionValue)}</span>
                  </div>
                </div>

                <div className="diff-actions" role="radiogroup" aria-label={`${fieldLabel(entry.field)}的处理方式`}>
                  <button
                    type="button"
                    role="radio"
                    aria-checked={false}
                    data-diff-action="text"
                    onClick={() => resolve(entry.field, "text")}
                  >
                    用文字层
                  </button>
                  <button
                    type="button"
                    role="radio"
                    aria-checked={false}
                    data-diff-action="vision"
                    onClick={() => resolve(entry.field, "vision")}
                  >
                    用视觉
                  </button>
                  <button
                    type="button"
                    role="radio"
                    aria-checked={manualField === entry.field}
                    data-diff-action="manual"
                    onClick={() => {
                      setManualField(entry.field);
                      setManualDraft(formatValue(entry.textValue) === "—" ? "" : formatValue(entry.textValue));
                    }}
                  >
                    手工修正
                  </button>
                </div>

                {manualField === entry.field ? (
                  <div className="diff-manual">
                    <input
                      type="text"
                      aria-label={`${fieldLabel(entry.field)}手工修正内容`}
                      value={manualDraft}
                      onChange={(event) => setManualDraft(event.target.value)}
                    />
                    <button
                      type="button"
                      data-diff-action="manual-apply"
                      onClick={() => resolve(entry.field, "manual", manualDraft)}
                    >
                      应用
                    </button>
                  </div>
                ) : null}
              </div>
            ))}
          </div>
        )}

        {resolved.length > 0 ? (
          <details className="diff-agreed">
            <summary>
              <Check size={12} /> 已判定（{resolved.length}）
            </summary>
            <div className="diff-agreed-list">
              {resolved.map((entry) => (
                <div className="diff-agreed-row" key={entry.field} data-field={entry.field}>
                  <strong>{fieldLabel(entry.field)}</strong>
                  <span>{formatValue(entry.textValue)}</span>
                </div>
              ))}
            </div>
          </details>
        ) : null}
      </Collapse>
    </section>
  );
}
