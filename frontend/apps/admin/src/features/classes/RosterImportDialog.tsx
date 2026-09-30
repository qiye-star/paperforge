/**
 * 名册导入对话框（docs/rebuild/14 §3.2，计划 R8 / R9）。流程：
 *   下载模板 → 选文件（2MB 客户端预检）→ 自动预览（`dryRun=true`，不落库）→
 *     有错：逐行错误表（全部行）+ 汇总，没有「确认导入」，改文件后重新选择；
 *     无错：计数 + 前 50 行预览 + 模式（仅名册 / 带账号）→ 确认导入 → 结果。
 * 带账号模式的结果里有一次性初始密码：只显示这一次、提供 CSV 下载，显示期间不能用 Esc / 点遮罩 / 右上角关闭，
 * 只能点「我已保存」。结果（含密码）只放在本组件 state 里，关闭时清空，并 `reset()` 掉 mutation（`gcTime: 0`）。
 * 预览用 `mode=account` 时如果服务端回 503 `casdoor_admin_unavailable`，「带账号」置灰并说明，退回仅名册。
 */
import { useEffect, useRef, useState, type ChangeEvent } from "react";
import { Download, FileUp } from "lucide-react";

import {
  ApiError,
  ROSTER_MAX_BYTES,
  useRosterDryRun,
  useRosterImport,
  type RosterImportMode,
  type RosterImportResult,
  type RosterRowError,
} from "@jianti/api-client";
import { Dialog } from "@jianti/ui";

import { ACCOUNT_UNAVAILABLE_MESSAGE, describeRosterError } from "./classErrors";
import {
  describeFailReason,
  describeSkipReason,
  ROSTER_ACTION_LABEL,
  rosterErrorsFromExtra,
  rosterFieldLabel,
  summarizeRosterErrors,
} from "./classesModel";
import { downloadCsv, initialPasswordsCsv, rosterTemplateCsv, safeFileName } from "./csvFiles";

export interface RosterImportDialogProps {
  open: boolean;
  classId: string;
  className: string;
  onClose: () => void;
}

/** 预览表最多展示的行数（与服务端 `rows` 上限一致，多出的只计数）。 */
const PREVIEW_ROWS = 50;

export function RosterErrorTable({ errors }: { errors: readonly RosterRowError[] }) {
  const { total, rows } = summarizeRosterErrors(errors);
  return (
    <div className="roster-errors" data-roster-errors>
      <p className="roster-errors-summary" role="alert">
        共 {total} 处错误{rows > 0 ? `，涉及 ${rows} 行` : ""}。文件里有错误时不能导入，请修改后重新选择文件。
      </p>
      <div className="roster-scroll roster-errors-scroll">
        <table className="roster-table">
          <thead>
            <tr>
              <th scope="col">行号</th>
              <th scope="col">字段</th>
              <th scope="col">问题</th>
            </tr>
          </thead>
          <tbody>
            {errors.map((error, index) => (
              <tr key={`${error.line}-${error.field}-${error.code}-${index}`} data-error-line={error.line}>
                <td className="roster-no">{error.line > 0 ? error.line : "—"}</td>
                <td>{rosterFieldLabel(error.field)}</td>
                <td>{error.message}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

export function RosterImportDialog({ open, classId, className, onClose }: RosterImportDialogProps) {
  const dryRun = useRosterDryRun();
  const importer = useRosterImport();
  const fileInput = useRef<HTMLInputElement>(null);
  const seq = useRef(0);

  const [file, setFile] = useState<File | null>(null);
  const [fileError, setFileError] = useState<string | null>(null);
  const [mode, setMode] = useState<RosterImportMode>("roster");
  const [accountUnavailable, setAccountUnavailable] = useState(false);
  const [preview, setPreview] = useState<RosterImportResult | null>(null);
  const [previewing, setPreviewing] = useState(false);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const [importing, setImporting] = useState(false);
  const [importError, setImportError] = useState<string | null>(null);
  const [result, setResult] = useState<RosterImportResult | null>(null);

  const dryRunReset = dryRun.reset;
  const importerReset = importer.reset;

  function resetAll() {
    seq.current += 1; // 让还在路上的预览结果作废
    setFile(null);
    setFileError(null);
    setMode("roster");
    setAccountUnavailable(false);
    setPreview(null);
    setPreviewing(false);
    setPreviewError(null);
    setImporting(false);
    setImportError(null);
    setResult(null);
    if (fileInput.current) fileInput.current.value = "";
    dryRunReset();
    importerReset();
  }

  // 外部把 open 置 false（或整个组件卸载）时也要丢掉结果（含一次性密码）。
  useEffect(() => {
    if (!open) resetAll();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);
  useEffect(() => () => {
    seq.current += 1;
  }, []);

  const showingPasswords = (result?.accounts.length ?? 0) > 0;
  const busy = previewing || importing;

  function close() {
    resetAll();
    onClose();
  }

  async function runPreview(target: File, targetMode: RosterImportMode, keepImportError = false) {
    const mine = ++seq.current;
    setPreviewing(true);
    setPreview(null);
    setPreviewError(null);
    if (!keepImportError) setImportError(null);
    try {
      const data = await dryRun.mutateAsync({ classId, file: target, fileName: target.name, mode: targetMode });
      if (mine !== seq.current) return;
      setPreview(data);
      setPreviewing(false);
    } catch (err) {
      if (mine !== seq.current) return;
      if (targetMode === "account" && err instanceof ApiError && err.code === "casdoor_admin_unavailable") {
        setAccountUnavailable(true);
        setMode("roster");
        await runPreview(target, "roster", keepImportError);
        return;
      }
      setPreviewError(describeRosterError(err));
      setPreviewing(false);
    }
  }

  function onPickFile(event: ChangeEvent<HTMLInputElement>) {
    const picked = event.target.files?.[0] ?? null;
    if (!picked) return;
    setFileError(null);
    if (picked.size > ROSTER_MAX_BYTES) {
      setFile(null);
      setPreview(null);
      setFileError("文件超过 2MB，请拆分后再导入");
      event.target.value = "";
      return;
    }
    setFile(picked);
    void runPreview(picked, mode);
  }

  function changeMode(next: RosterImportMode) {
    if (next === mode || busy) return;
    if (next === "account" && accountUnavailable) return;
    setMode(next);
    if (file) void runPreview(file, next);
  }

  async function confirmImport() {
    if (!file || !preview || !preview.valid || importing) return;
    setImporting(true);
    setImportError(null);
    try {
      const data = await importer.mutateAsync({ classId, file, fileName: file.name, mode });
      setResult(data);
    } catch (err) {
      if (err instanceof ApiError && err.code === "roster_invalid") {
        // 预览之后文件内容没变、但名册被别人改过（例如改名冲突）：把服务端给的全部行错误当预览结果展示。
        setPreview({ ...preview, valid: false, errors: rosterErrorsFromExtra(err.extra) });
      } else if (err instanceof ApiError && err.code === "casdoor_admin_unavailable") {
        setAccountUnavailable(true);
        setMode("roster");
        setImportError(ACCOUNT_UNAVAILABLE_MESSAGE);
        void runPreview(file, "roster", true);
      } else {
        setImportError(describeRosterError(err));
      }
    } finally {
      setImporting(false);
    }
  }

  const invalid = preview !== null && (!preview.valid || preview.errors.length > 0);
  const canConfirm = preview !== null && !invalid && !busy;

  let footer;
  if (result) {
    footer = (
      <button type="button" className="btn btn-primary" data-roster-done onClick={close}>
        {showingPasswords ? "我已保存" : "完成"}
      </button>
    );
  } else {
    footer = (
      <>
        <button type="button" className="btn" disabled={importing} onClick={close} data-roster-cancel>
          取消
        </button>
        {invalid ? null : (
          <button type="button" className="btn btn-primary" disabled={!canConfirm} onClick={() => void confirmImport()} data-roster-confirm>
            {importing ? "导入中…" : "确认导入"}
          </button>
        )}
      </>
    );
  }

  return (
    <Dialog
      open={open}
      onClose={close}
      title="导入名册"
      description={`导入到「${className}」。CSV 表头认「学号 / 姓名 / 座号」（也认 studentNo、name、seat 等写法），一次最多 2000 行。`}
      size="lg"
      className="roster-import-dialog"
      dismissible={!busy && !showingPasswords}
      hideClose={showingPasswords}
      footer={footer}
    >
      {result ? (
        <ImportResult result={result} className={className} />
      ) : (
        <div className="roster-import">
          <div className="roster-import-pick">
            <button
              type="button"
              className="btn btn-small"
              data-roster-template
              onClick={() => downloadCsv("名册模板.csv", rosterTemplateCsv())}
            >
              <Download size={14} aria-hidden="true" /> 下载模板
            </button>
            <label className="btn btn-small roster-file-btn">
              <FileUp size={14} aria-hidden="true" /> {file ? "重新选择文件" : "选择 CSV 文件"}
              <input
                ref={fileInput}
                type="file"
                accept=".csv,text/csv"
                aria-label="名册文件"
                data-roster-file
                disabled={busy}
                onChange={onPickFile}
              />
            </label>
            {file ? <span className="muted roster-file-name" title={file.name}>{file.name}</span> : null}
          </div>

          {fileError ? (
            <p className="field-error" role="alert" data-roster-file-error>
              {fileError}
            </p>
          ) : null}

          {file ? (
            <fieldset className="roster-mode" disabled={busy}>
              <legend>导入方式</legend>
              <label className="roster-mode-option">
                <input type="radio" name="roster-mode" checked={mode === "roster"} onChange={() => changeMode("roster")} data-roster-mode="roster" />
                <span>
                  <b>仅名册</b>
                  <small>只登记学生名单，没有登录账号（适合纸质作业）</small>
                </span>
              </label>
              <label className={accountUnavailable ? "roster-mode-option is-disabled" : "roster-mode-option"}>
                <input
                  type="radio"
                  name="roster-mode"
                  checked={mode === "account"}
                  disabled={accountUnavailable}
                  onChange={() => changeMode("account")}
                  data-roster-mode="account"
                />
                <span>
                  <b>带账号（生成初始密码）</b>
                  <small>
                    {accountUnavailable
                      ? ACCOUNT_UNAVAILABLE_MESSAGE
                      : "为每名学生创建登录账号并生成初始密码，导入后只显示一次"}
                  </small>
                </span>
              </label>
            </fieldset>
          ) : null}

          {previewing ? (
            <p className="muted" role="status" data-roster-previewing>
              正在检查文件…
            </p>
          ) : null}
          {previewError ? (
            <p className="field-error" role="alert" data-roster-preview-error>
              {previewError}
            </p>
          ) : null}
          {importError ? (
            <p className="field-error" role="alert" data-roster-import-error>
              {importError}
            </p>
          ) : null}

          {preview && !previewing ? (
            invalid ? (
              <RosterErrorTable errors={preview.errors} />
            ) : (
              <PreviewBody preview={preview} mode={mode} />
            )
          ) : null}
        </div>
      )}
    </Dialog>
  );
}

function Count({ label, value, tone }: { label: string; value: number; tone?: "warn" }) {
  return (
    <div className={tone === "warn" ? "roster-count is-warn" : "roster-count"}>
      <span>{label}</span>
      <b>{value}</b>
    </div>
  );
}

function PreviewBody({ preview, mode }: { preview: RosterImportResult; mode: RosterImportMode }) {
  const shown = preview.rows.slice(0, PREVIEW_ROWS);
  const total = preview.willCreate + preview.willUpdate + preview.unchanged;
  return (
    <div className="roster-preview" data-roster-preview>
      <div className="roster-counts">
        <Count label="将新增" value={preview.willCreate} />
        <Count label="将更新" value={preview.willUpdate} />
        <Count label="无变化" value={preview.unchanged} />
        {mode === "account" ? <Count label="将创建账号" value={preview.willCreateAccounts} /> : null}
      </div>
      <p className="muted roster-preview-note">
        {total > shown.length ? `共 ${total} 行，下表只列前 ${shown.length} 行。` : `共 ${total} 行。`}
        未发现错误，可以导入。
      </p>
      <div className="roster-scroll roster-preview-scroll">
        <table className="roster-table">
          <thead>
            <tr>
              <th scope="col">行号</th>
              <th scope="col">学号</th>
              <th scope="col">姓名</th>
              <th scope="col">座号</th>
              <th scope="col">导入后</th>
            </tr>
          </thead>
          <tbody>
            {shown.map((row) => (
              <tr key={`${row.line}-${row.studentNo}`}>
                <td className="roster-no">{row.line}</td>
                <td className="roster-no">{row.studentNo}</td>
                <td>{row.name}</td>
                <td className="roster-seat">{row.seatNumber ?? "—"}</td>
                <td>{ROSTER_ACTION_LABEL[row.action]}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

function ImportResult({ result, className }: { result: RosterImportResult; className: string }) {
  const hasAccounts = result.accounts.length > 0;
  return (
    <div className="roster-result" data-roster-result>
      <div className="roster-counts">
        <Count label="新增" value={result.createdCount} />
        <Count label="更新" value={result.updatedCount} />
        <Count label="跳过" value={result.skipped.length} />
        <Count label="失败" value={result.failed.length} tone={result.failed.length ? "warn" : undefined} />
        {result.mode === "account" ? <Count label="已创建账号" value={result.accounts.length} /> : null}
      </div>

      {hasAccounts ? (
        <section className="roster-passwords" aria-label="初始密码">
          <p className="roster-once-note" role="alert" data-roster-once-note>
            仅显示一次，关闭后无法再次查看。请先下载初始密码清单，再点「我已保存」。
          </p>
          <div className="roster-passwords-actions">
            <button
              type="button"
              className="btn btn-primary btn-small"
              data-roster-download-passwords
              onClick={() => downloadCsv(`初始密码-${safeFileName(className)}.csv`, initialPasswordsCsv(result.accounts))}
            >
              <Download size={14} aria-hidden="true" /> 下载初始密码
            </button>
          </div>
          <div className="roster-scroll roster-passwords-scroll">
            <table className="roster-table" data-roster-passwords>
              <thead>
                <tr>
                  <th scope="col">学号</th>
                  <th scope="col">姓名</th>
                  <th scope="col">用户名</th>
                  <th scope="col">初始密码</th>
                </tr>
              </thead>
              <tbody>
                {result.accounts.map((account) => (
                  <tr key={account.studentNo}>
                    <td className="roster-no">{account.studentNo}</td>
                    <td>{account.name}</td>
                    <td className="roster-mono">{account.username}</td>
                    <td className="roster-mono">{account.initialPassword}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      ) : null}

      {result.skipped.length > 0 ? (
        <NoteList title="已跳过" items={result.skipped} describe={describeSkipReason} />
      ) : null}
      {result.failed.length > 0 ? (
        <>
          <NoteList title="失败" items={result.failed} describe={describeFailReason} />
          <p className="muted">失败的行没有写入。处理原因后重新导入同一个文件即可，已建好账号的学生会被跳过，不会重复创建。</p>
        </>
      ) : null}
    </div>
  );
}

function NoteList({
  title,
  items,
  describe,
}: {
  title: string;
  items: readonly { studentNo: string; reason: string }[];
  describe: (reason: string) => string;
}) {
  return (
    <section className="roster-notes">
      <h3>{title}（{items.length}）</h3>
      <ul>
        {items.map((item) => (
          <li key={`${item.studentNo}-${item.reason}`}>
            <span className="roster-no">{item.studentNo}</span> {describe(item.reason)}
          </li>
        ))}
      </ul>
    </section>
  );
}
