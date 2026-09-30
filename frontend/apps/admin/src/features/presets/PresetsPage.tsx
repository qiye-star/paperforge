/**
 * `/presets` 组卷预设模板（docs/plan/14 Wave D · D3/D5，docs/rebuild/14 §4.3；仅平台运营）。
 * 按预设键分组列出版本（草稿 / 已发布 / 已停用）：以任一版本为起点新建草稿、修改草稿、发布、停用。
 * 版本化的意义：发布只影响新建的试卷，已有试卷仍按创建时的版本排版。
 */
import { useMemo, useState } from "react";
import { Eye, FilePlus2, LayoutTemplate, Pencil } from "lucide-react";

import {
  usePlatformPaperPresets,
  usePublishPresetVersion,
  useRetirePresetVersion,
  type PlatformPresetVersion,
} from "@jianti/api-client";
import { ConfirmDialog, EmptyState, PageHeader, SkeletonRows, useToast } from "@jianti/ui";

import { sharedTimeText } from "../bank/bankModel";
import { PresetEditorSheet, type EditorTarget } from "./PresetEditorSheet";
import { PresetStructurePreview } from "./PresetStructurePreview";
import { STATUS_LABEL, describePresetError, groupByKey } from "./presetsModel";
import "./presets.css";

type Pending = { kind: "publish" | "retire"; version: PlatformPresetVersion };

function statusClass(status: PlatformPresetVersion["status"]): string {
  return status === "published" ? "pill green" : status === "draft" ? "pill orange" : "pill gray";
}

export default function PresetsPage() {
  const toast = useToast();
  const query = usePlatformPaperPresets();
  const publish = usePublishPresetVersion();
  const retire = useRetirePresetVersion();
  const [editor, setEditor] = useState<EditorTarget | null>(null);
  const [pending, setPending] = useState<Pending | null>(null);
  const [previewKey, setPreviewKey] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const versions = useMemo(() => query.data ?? [], [query.data]);
  const groups = useMemo(() => groupByKey(versions), [versions]);
  const busy = publish.isPending || retire.isPending;

  async function confirmPending() {
    const current = pending;
    if (!current) return;
    setPending(null);
    setError(null);
    const { key, version } = current.version;
    try {
      if (current.kind === "publish") {
        await publish.mutateAsync({ key, version });
        toast({ kind: "done", text: `第 ${version} 版已发布：新建的试卷会使用它，已有试卷不受影响` });
      } else {
        await retire.mutateAsync({ key, version });
        toast({ kind: "done", text: `第 ${version} 版已停用：新建的试卷不再使用它，已有试卷不受影响` });
      }
    } catch (err) {
      const described = describePresetError(err);
      setError([described.message, ...described.fieldErrors].join(" "));
    }
  }

  const pendingName = pending ? pending.version.definition.name : "";

  return (
    <div className="page-shell presets-page">
      <PageHeader
        title="组卷预设模板"
        icon={<LayoutTemplate />}
        summary={<span>预设是教师组卷时可选的版式。修改要先建一个新版本，发布后只影响新建的试卷，已有试卷仍按创建时的版本排版。</span>}
      />

      {error ? (
        <p className="form-error presets-error" role="alert" data-preset-error>
          {error}
        </p>
      ) : null}

      {query.isError ? (
        <div className="form-error presets-error" role="alert">
          <span>预设列表读取失败，请检查网络后重试。</span>
          <button type="button" className="btn btn-small" onClick={() => void query.refetch()}>
            重试
          </button>
        </div>
      ) : query.isPending ? (
        <SkeletonRows rows={4} variant="question" label="正在读取预设…" />
      ) : groups.length === 0 ? (
        <EmptyState title="还没有任何预设" description="服务端还没有播种预设（部署后运行一次 seed-paper-presets），教师端会先使用内置的第 1 版。" />
      ) : (
        groups.map((group) => {
          const starting = group.versions.find((item) => item.status === "published") ?? group.versions[0];
          return (
            <section key={group.key} className="card preset-group" data-preset-key={group.key} aria-label={`预设 ${group.name}`}>
              <header className="preset-group-head">
                <div>
                  <h2>{group.name}</h2>
                  <p className="preset-group-sub">
                    <code>{group.key}</code>
                    <span>{group.publishedVersion !== null ? `当前发布：第 ${group.publishedVersion} 版` : "没有已发布版本"}</span>
                  </p>
                </div>
                {starting ? (
                  <button type="button" className="btn btn-small" data-new-version={group.key} onClick={() => setEditor({ kind: "create", presetKey: group.key, base: starting })}>
                    <FilePlus2 size={13} aria-hidden="true" /> 新建版本
                  </button>
                ) : null}
              </header>
              <ul className="preset-versions">
                {group.versions.map((item) => {
                  const rowKey = `${item.key}:${item.version}`;
                  const previewing = previewKey === rowKey;
                  return (
                    <li key={rowKey} data-version-row={rowKey}>
                      <div className="preset-version-line">
                        <span className="preset-version-no">第 {item.version} 版</span>
                        <span className={statusClass(item.status)} data-status={item.status}>
                          {STATUS_LABEL[item.status]}
                        </span>
                        <span className="preset-version-note">{item.note || "无备注"}</span>
                        <span className="preset-version-time">{sharedTimeText(item.updatedAt)}</span>
                        <span className="preset-version-actions">
                          <button type="button" className="btn btn-small btn-ghost" data-preview={rowKey} aria-expanded={previewing} onClick={() => setPreviewKey(previewing ? null : rowKey)}>
                            <Eye size={13} aria-hidden="true" /> 结构
                          </button>
                          <button type="button" className="btn btn-small btn-ghost" data-based-on={rowKey} onClick={() => setEditor({ kind: "create", presetKey: item.key, base: item })}>
                            以此新建
                          </button>
                          {item.status === "draft" ? (
                            <>
                              <button type="button" className="btn btn-small btn-ghost" data-edit={rowKey} onClick={() => setEditor({ kind: "edit", version: item })}>
                                <Pencil size={13} aria-hidden="true" /> 编辑
                              </button>
                              <button type="button" className="btn btn-small btn-primary" disabled={busy} data-publish={rowKey} onClick={() => setPending({ kind: "publish", version: item })}>
                                发布
                              </button>
                            </>
                          ) : null}
                          {item.status === "published" ? (
                            <button type="button" className="btn btn-small" disabled={busy} data-retire={rowKey} onClick={() => setPending({ kind: "retire", version: item })}>
                              停用
                            </button>
                          ) : null}
                        </span>
                      </div>
                      {previewing ? <PresetStructurePreview definition={item.definition} /> : null}
                    </li>
                  );
                })}
              </ul>
            </section>
          );
        })
      )}

      <PresetEditorSheet target={editor} allVersions={versions} onClose={() => setEditor(null)} />

      <ConfirmDialog
        open={pending?.kind === "publish"}
        title={pending ? `发布「${pendingName}」第 ${pending.version.version} 版？` : "发布版本"}
        message="发布后，教师新建的试卷会使用这个版本。只影响新建试卷，已有试卷仍按创建时的版本排版，不会变样。"
        note="发布后这个版本的内容不能再修改；要调整就再建一个新版本。"
        confirmLabel="确认发布"
        onConfirm={() => void confirmPending()}
        onCancel={() => setPending(null)}
      />
      <ConfirmDialog
        open={pending?.kind === "retire"}
        title={pending ? `停用「${pendingName}」第 ${pending.version.version} 版？` : "停用版本"}
        message="停用后，新建的试卷不再使用这个版本；已有试卷仍按创建时的版本排版，可以照常打开和打印。"
        note="一套预设至少要保留一个已发布版本：唯一的已发布版本不能停用，需要先发布另一个版本。"
        confirmLabel="确认停用"
        tone="danger"
        onConfirm={() => void confirmPending()}
        onCancel={() => setPending(null)}
      />
    </div>
  );
}
