/**
 * 答案卷补充导入弹窗——把 docs/rebuild/10 §2.6 的**五项修复**做成可见的界面：
 *
 * 1. **没有审核门槛**：对未审核的题目也能补答案——弹窗顶部明说这句，代码里也不检查任何 status。
 * 2. 按节 + 归一化题号匹配在服务端完成（不在这里重复实现），这里只呈现四类统计。
 * 3. `overwrite` 勾选框**默认关闭**，旁边是「会覆盖已有的人工修正」的提示——默认只填空。
 * 4. 答案 PDF 已落盘（走与页图相同的票据路径，见 `runAnswerImportPipeline.ts`），这里只是入口。
 * 5. `unknownNumbers` **逐条列出**，每条配一个可搜索的题目下拉框 + 「绑定」，调用 `/bind`。
 *
 * 复用旧的 `.delete-dialog-backdrop`/`.delete-dialog` 弹窗约定（`@jianti/ui` 里没有通用
 * `<Dialog>`，见 docs/plan/10 §3.1 对 `AnswerImportDialog` 的说明）。
 *
 * 纯展示 + 回调：状态与取数在 `UploadPage`（`useAnswerImportOrchestration`、
 * `useAnswerQuestionOptions`、`useBindUnknownAnswer`），因此本组件可以脱离 Query/Router 断言
 * 默认值与列表渲染。
 */
import { useMemo, useState, type ChangeEvent } from "react";

import type { AnswerImportPipelineResult } from "../lib/runAnswerImportPipeline";
import type { FileProgress } from "../lib/runFilePipeline";
import type { AnswerQuestionOption } from "../lib/answerImportQuestions";

interface AnswerImportDialogProps {
  open: boolean;
  targetDocumentId: string | null;
  targetDocumentName?: string | null;
  /** 可绑定的题目（来自该文档的审核组合 GET，含未审核题目）。 */
  questionOptions: readonly AnswerQuestionOption[];
  optionsLoading?: boolean;
  isRunning: boolean;
  progress: FileProgress | null;
  result: AnswerImportPipelineResult | null;
  onClose: () => void;
  onSubmit: (file: File, overwrite: boolean) => void;
  onBind?: (number: string, questionId: string) => void;
  bindPending?: boolean;
}

const MAX_PICKER_OPTIONS = 50;

function optionLabel(option: AnswerQuestionOption): string {
  const stem = option.stem.length > 24 ? `${option.stem.slice(0, 24)}…` : option.stem;
  return `第 ${option.number} 题 · ${option.sectionLabel} · ${stem}`;
}

/** 一条未匹配题号 + 可搜索的题目下拉框。搜索匹配题号 / 分节名 / 题干。 */
function UnknownNumberBinder({
  number,
  options,
  disabled,
  onBind,
}: {
  number: string;
  options: readonly AnswerQuestionOption[];
  disabled: boolean;
  onBind?: (number: string, questionId: string) => void;
}) {
  const [query, setQuery] = useState("");
  const [selectedId, setSelectedId] = useState("");

  const filtered = useMemo(() => {
    const keyword = query.trim().toLowerCase();
    const matched = keyword
      ? options.filter((option) =>
          `${option.number} ${option.sectionLabel} ${option.stem}`.toLowerCase().includes(keyword),
        )
      : options;
    return matched.slice(0, MAX_PICKER_OPTIONS);
  }, [options, query]);

  return (
    <li className="answer-import-unknown-row">
      <span className="answer-import-unknown-number">第 {number} 题</span>
      <input
        className="answer-import-search"
        type="search"
        placeholder="搜索题号或题干"
        value={query}
        aria-label={`搜索第 ${number} 题要绑定的题目`}
        onChange={(event) => setQuery(event.target.value)}
      />
      <select
        className="answer-import-picker"
        value={selectedId}
        aria-label={`第 ${number} 题绑定到`}
        onChange={(event) => setSelectedId(event.target.value)}
      >
        <option value="">选择要绑定的题目…</option>
        {filtered.map((option) => (
          <option key={option.id} value={option.id}>
            {optionLabel(option)}
          </option>
        ))}
      </select>
      <button
        type="button"
        className="btn answer-import-bind"
        disabled={!selectedId || disabled}
        onClick={() => onBind?.(number, selectedId)}
      >
        绑定
      </button>
    </li>
  );
}

export function AnswerImportDialog({
  open,
  targetDocumentId,
  targetDocumentName,
  questionOptions,
  optionsLoading = false,
  isRunning,
  progress,
  result,
  onClose,
  onSubmit,
  onBind,
  bindPending = false,
}: AnswerImportDialogProps) {
  const [file, setFile] = useState<File | null>(null);
  // 修复项 #3：默认只填空。勾选才是覆盖——默认 false，不跟随任何服务端值。
  const [overwrite, setOverwrite] = useState(false);

  if (!open) return null;

  const stats = result?.stats ?? null;
  const unknownNumbers = stats?.unknownNumbers ?? [];
  const lowConfidenceNumbers = stats?.lowConfidenceNumbers ?? [];
  const missingNumbers = stats?.missingNumbers ?? [];

  function handleFile(event: ChangeEvent<HTMLInputElement>): void {
    setFile(event.target.files?.[0] ?? null);
  }

  return (
    <div className="delete-dialog-backdrop">
      <div
        className="delete-dialog answer-import-dialog"
        role="dialog"
        aria-modal="true"
        aria-label="答案卷补充导入"
      >
        <button type="button" className="dialog-close" onClick={onClose} aria-label="关闭">
          ×
        </button>
        <h2>答案卷补充导入</h2>
        <p className="answer-import-target">
          目标试卷：{targetDocumentName ?? targetDocumentId ?? "（未选择）"}
        </p>
        <p className="answer-import-note">
          对尚未审核的文档也可以补答案——先入库、后补答案是支持的流程，没有审核门槛。
        </p>

        <label className="answer-import-file">
          <span>答案卷 PDF</span>
          <input type="file" accept="application/pdf,.pdf" onChange={handleFile} />
          <small>{file ? file.name : "选择答案卷 PDF（最多 80 页、60 MB）"}</small>
        </label>

        <label className="answer-import-overwrite paper-checkbox">
          <input
            type="checkbox"
            checked={overwrite}
            onChange={(event) => setOverwrite(event.target.checked)}
          />
          <span>覆盖已有答案</span>
        </label>
        <p className="answer-import-warning">勾选后会覆盖已有的人工修正。默认只填空。</p>

        <div className="answer-import-actions">
          <button
            type="button"
            className="btn"
            disabled={!file || isRunning}
            onClick={() => {
              if (file) onSubmit(file, overwrite);
            }}
          >
            {isRunning ? "导入中…" : "开始导入"}
          </button>
        </div>

        {isRunning && progress ? (
          <p className="answer-import-progress">
            正在提交第 {progress.batch ?? 1}/{progress.batchCount ?? 1} 批（每批 4 页）
          </p>
        ) : null}

        {result ? (
          result.status === "failed" ? (
            <p className="answer-import-error">
              导入失败：{result.error?.message ?? "请稍后重试"}
              {result.importId ? `（可用同一次导入 id ${result.importId} 重试）` : ""}
            </p>
          ) : (
            <div className="answer-import-stats">
              <span className="answer-import-stat">
                已匹配 <b>{stats?.matchCount ?? 0}</b> 题
              </span>
              <span className="answer-import-stat">
                低置信 <b>{lowConfidenceNumbers.length}</b>
              </span>
              <span className="answer-import-stat">
                未匹配 <b>{unknownNumbers.length}</b>
              </span>
              <span className="answer-import-stat">
                仍缺答案 <b>{missingNumbers.length}</b>
              </span>
            </div>
          )
        ) : null}

        {lowConfidenceNumbers.length > 0 ? (
          <p className="answer-import-low">低置信题号：{lowConfidenceNumbers.join("、")}</p>
        ) : null}
        {missingNumbers.length > 0 ? (
          <p className="answer-import-missing">答案卷里仍缺：{missingNumbers.join("、")}</p>
        ) : null}

        {unknownNumbers.length > 0 ? (
          <section className="answer-import-unknown" aria-label="未匹配题号">
            <h3>未匹配题号（请人工绑定）</h3>
            <p className="answer-import-unknown-hint">
              {optionsLoading
                ? "正在读取本文档的题目…"
                : "这些题号在答案卷里出现了，但没能对上题目。为每一条选择一个目标题目后点「绑定」。"}
            </p>
            <ul className="answer-import-unknown-list">
              {unknownNumbers.map((number) => (
                <UnknownNumberBinder
                  key={number}
                  number={number}
                  options={questionOptions}
                  disabled={bindPending || optionsLoading}
                  onBind={onBind}
                />
              ))}
            </ul>
          </section>
        ) : null}
      </div>
    </div>
  );
}
