/**
 * 答案卷补充导入弹窗——把 docs/rebuild/10 §2.6 的**五项修复**做成可见的界面：
 *
 * 1. **没有审核门槛**：对未审核的题目也能补答案——弹窗顶部明说这句，代码里也不检查任何 status。
 * 2. 按节 + 归一化题号匹配在服务端完成（不在这里重复实现），这里只呈现四类统计。
 * 3. `overwrite` 勾选框**默认关闭**，旁边是「会覆盖已有的人工修正」的提示——默认只填空。
 * 4. 答案 PDF 已落盘（走与页图相同的票据路径，见 `runAnswerImportPipeline.ts`），这里只是入口。
 * 5. `unknownNumbers` **逐条列出**，每条配一个可搜索的题目下拉框 + 「绑定」，调用 `/bind`。
 *
 * findings fix round 2 补的一条**不变量**：`open` 转 `false` 时清空文件槽与 `overwrite`（本元素
 * 从不卸载，见下方 `useEffect`）——否则为另一份文档重开时会带着上一份文档的答案 PDF 与覆盖勾选。
 *
 * 复用旧的 `.delete-dialog-backdrop`/`.delete-dialog` 弹窗约定（`@jianti/ui` 里没有通用
 * `<Dialog>`，见 docs/plan/10 §3.1 对 `AnswerImportDialog` 的说明）。
 *
 * 纯展示 + 回调：状态与取数在 `UploadPage`（`useAnswerImportOrchestration`、
 * `useAnswerQuestionOptions`、`useBindUnknownAnswer`），因此本组件可以脱离 Query 断言默认值与列表
 * 渲染。唯一的例外是同名拦截（docs/rebuild/10f §二，答案卷也经过 `POST /documents`）那一块：
 * 「查看已有的」是 react-router 的 `<Link>`（站内导航，不能整页跳——token 只在内存里），所以只有
 * 渲染 `duplicate_name` 结果时才需要 Router；「仍然上传」带 `allowDuplicate: true` 重新提交同一份文件。
 */
import { useEffect, useState, type ChangeEvent } from "react";
import { Link } from "react-router";

import { duplicateNameDetail } from "../lib/duplicateDocument";
import type { AnswerImportPipelineResult } from "../lib/runAnswerImportPipeline";
import type { FileProgress } from "../lib/runFilePipeline";
import { filterQuestionOptions, type AnswerQuestionOption } from "../lib/answerImportQuestions";

interface AnswerImportDialogProps {
  open: boolean;
  targetDocumentId: string | null;
  targetDocumentName?: string | null;
  /** 可绑定的题目（来自该文档的审核组合 GET，含未审核题目）。 */
  questionOptions: readonly AnswerQuestionOption[];
  optionsLoading?: boolean;
  /**
   * 题目列表读取失败——此时下拉框只有占位项、无法绑定，提示文案必须**说实话**（findings fix
   * round 2，finding #5：此前 `retry: false` 且没人看 `isError`，界面还承诺"选一个目标题目"）。
   */
  optionsError?: boolean;
  isRunning: boolean;
  progress: FileProgress | null;
  result: AnswerImportPipelineResult | null;
  /** 已经成功绑定、应当从未匹配列表里消失的题号（findings fix round 2，finding #4）。 */
  boundNumbers?: readonly string[];
  /** 绑定失败的中文说明（`ApiError.message`）；非空时在未匹配区内呈现。 */
  bindError?: string | null;
  onClose: () => void;
  /** 第三个参数只在「仍然上传」时给（`{allowDuplicate: true}`）；普通提交只传前两个。 */
  onSubmit: (file: File, overwrite: boolean, options?: { allowDuplicate?: boolean }) => void;
  onBind?: (number: string, questionId: string) => void;
  bindPending?: boolean;
}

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

  const filtered = filterQuestionOptions(options, query);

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
  optionsError = false,
  isRunning,
  progress,
  result,
  boundNumbers = [],
  bindError = null,
  onClose,
  onSubmit,
  onBind,
  bindPending = false,
}: AnswerImportDialogProps) {
  const [file, setFile] = useState<File | null>(null);
  // 修复项 #3：默认只填空。勾选才是覆盖——默认 false，不跟随任何服务端值。
  const [overwrite, setOverwrite] = useState(false);

  // **关闭即清空**（findings fix round 2，Critical）：本组件挂在 `UploadPage` 里、元素从不卸载，
  // hooks 又都在 `if (!open)` 早退之上，所以不主动重置的话，为**另一份文档**重新打开时，上一份
  // 文档的答案 PDF 还留在文件槽里、`overwrite` 还勾着，一键就导入错文档的答案——直接违背规格
  // §2.6 修复项 #3「默认只填空，覆盖需教师显式选择」。每次 `open` 转 false 就重置，于是每次
  // 重开都是空槽 + 关闭的勾选。
  useEffect(() => {
    if (open) return;
    setFile(null);
    setOverwrite(false);
  }, [open]);

  if (!open) return null;

  const stats = result?.stats ?? null;
  // 已成功绑定的题号从未匹配列表里去掉——否则绑完还挂在那里，「未匹配 N」也不动（finding #4）。
  const bound = new Set(boundNumbers);
  const unknownNumbers = (stats?.unknownNumbers ?? []).filter((number) => !bound.has(number));
  const lowConfidenceNumbers = stats?.lowConfidenceNumbers ?? [];
  const missingNumbers = stats?.missingNumbers ?? [];

  function handleFile(event: ChangeEvent<HTMLInputElement>): void {
    setFile(event.target.files?.[0] ?? null);
  }

  // 同名拦截：已有那份上次没传完时没什么可"查看"的（与上传任务行同一条规则，docs/rebuild/10f §2.3）。
  // 「仍然上传」只对**提示说的那份文件**给——教师已经换了文件槽里的文件，就不替他放行一份没看过提示的。
  const duplicate = result?.status === "duplicate_name" ? result.duplicate : null;
  const viewExistingId =
    duplicate && duplicate.existing.status !== "uploading" ? duplicate.existing.documentId : null;
  const canForceUpload = Boolean(file) && file?.name === result?.fileName;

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
          ) : result.status === "duplicate_name" ? (
            <div className="answer-import-duplicate" role="status">
              <p>
                <strong>该文档已上传</strong>
                <span>{duplicate ? duplicateNameDetail(duplicate) : "同名文档此前已上传"}</span>
              </p>
              <div className="answer-import-duplicate-actions">
                {viewExistingId ? (
                  <Link className="btn" to={`/documents/${viewExistingId}/review`}>
                    查看已有的
                  </Link>
                ) : null}
                {canForceUpload ? (
                  <button
                    type="button"
                    className="btn"
                    disabled={isRunning}
                    onClick={() => {
                      if (file) onSubmit(file, overwrite, { allowDuplicate: true });
                    }}
                  >
                    仍然上传
                  </button>
                ) : null}
              </div>
            </div>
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
                : optionsError
                  ? "读取本文档的题目失败，暂时不能绑定。请关闭弹窗后重试，或稍后再打开。"
                  : "这些题号在答案卷里出现了，但没能对上题目。为每一条选择一个目标题目后点「绑定」。"}
            </p>
            {bindError ? (
              <p className="answer-import-error" role="alert">
                绑定失败：{bindError}
              </p>
            ) : null}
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
