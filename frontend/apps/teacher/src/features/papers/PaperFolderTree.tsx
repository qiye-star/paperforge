/**
 * 卷库左栏：「全部试卷」「根目录」+ 递归文件夹（缩进、直属计数、展开 / 折叠），「新建」在当前文件夹下；
 * 文件夹行悬停出「重命名 / 移动到… / 删除」（画板 J-Papers）。
 *
 * 写操作全走 Task 9 的 hook（成功后由 hook 失效 `/paper-library`），这里**不做任何本地修补**：新文件夹、
 * 新名字、新位置都等重新请求回来再出现。错误只按 `error.code` 映射（`describePaperError`）显示在对话框里。
 */
import { useMemo, useState, type CSSProperties, type ReactNode } from "react";
import { ChevronDown, ChevronRight, FolderInput, Pencil, Trash2 } from "lucide-react";
import {
  useCreatePaperFolder,
  useDeletePaperFolder,
  useUpdatePaperFolder,
  type components,
} from "@jianti/api-client";

import { ConfirmDialog } from "../settings/shared/ConfirmDialog";
import type { LibraryState } from "./libraryUrl";
import { MoveDialog, type MoveTarget } from "./MoveDialog";
import { NameDialog } from "./NameDialog";
import { describePaperError } from "./paperErrors";
import { childFolders, folderPath, folderSubtreeIds } from "./paperLibraryModel";

type PaperFolder = components["schemas"]["PaperFolderOut"];
type PaperSummary = components["schemas"]["PaperSummaryOut"];

/** 与后端 `folder_tree.py` 一致：名称 1~80 字。 */
const FOLDER_NAME_MAX = 80;

export type PaperFolderTreeProps = {
  folders: readonly PaperFolder[];
  papers: readonly PaperSummary[];
  current: LibraryState["folder"];
  onSelect(folder: LibraryState["folder"]): void;
  onFolderDeleted(folderId: string): void;
};

type DialogState =
  | { kind: "create"; parentId: string | null }
  | { kind: "rename"; folder: PaperFolder }
  | { kind: "move"; folder: PaperFolder }
  | { kind: "delete"; folder: PaperFolder }
  | null;

export function PaperFolderTree({ folders, papers, current, onSelect, onFolderDeleted }: PaperFolderTreeProps) {
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(() => new Set());
  const [dialog, setDialog] = useState<DialogState>(null);
  const createFolder = useCreatePaperFolder();
  const updateFolder = useUpdatePaperFolder();
  const deleteFolder = useDeletePaperFolder();

  const rootCount = useMemo(() => papers.filter((paper) => paper.folderId === null).length, [papers]);

  function open(next: NonNullable<DialogState>) {
    createFolder.reset();
    updateFolder.reset();
    deleteFolder.reset();
    setDialog(next);
  }

  const close = () => setDialog(null);

  function toggle(id: string) {
    setCollapsed((previous) => {
      const next = new Set(previous);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  function renderLevel(parentId: string | null, depth: number): ReactNode[] {
    return childFolders(parentId, folders).flatMap((folder) => {
      const hasChildren = folders.some((item) => item.parentId === folder.id);
      const expanded = hasChildren && !collapsed.has(folder.id);
      const row = (
        <div
          key={folder.id}
          className="paper-folder-row"
          data-folder-id={folder.id}
          data-depth={depth}
          style={{ "--depth": depth } as CSSProperties}
        >
          {hasChildren ? (
            <button
              type="button"
              className="paper-folder-toggle"
              aria-expanded={expanded}
              aria-label={`${expanded ? "折叠" : "展开"} ${folder.name}`}
              onClick={() => toggle(folder.id)}
            >
              {expanded ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
            </button>
          ) : (
            <span className="paper-folder-toggle" aria-hidden="true" />
          )}
          <button
            type="button"
            className="paper-folder-item"
            aria-current={current === folder.id ? "true" : undefined}
            onClick={() => onSelect(folder.id)}
          >
            <span className="paper-folder-name">{folder.name}</span>
            <span className="paper-folder-count">{folder.paperCount}</span>
          </button>
          <span className="paper-folder-actions">
            <button type="button" aria-label={`重命名文件夹 ${folder.name}`} title="重命名" onClick={() => open({ kind: "rename", folder })}>
              <Pencil size={13} />
            </button>
            <button type="button" aria-label={`移动文件夹 ${folder.name}`} title="移动到…" onClick={() => open({ kind: "move", folder })}>
              <FolderInput size={13} />
            </button>
            <button type="button" aria-label={`删除文件夹 ${folder.name}`} title="删除" onClick={() => open({ kind: "delete", folder })}>
              <Trash2 size={13} />
            </button>
          </span>
        </div>
      );
      return expanded ? [row, ...renderLevel(folder.id, depth + 1)] : [row];
    });
  }

  function fixedItem(folder: "all" | "root", label: string, count: number) {
    return (
      <button
        type="button"
        className="paper-folder-item paper-folder-fixed"
        aria-current={current === folder ? "true" : undefined}
        onClick={() => onSelect(folder)}
      >
        <span className="paper-folder-name">{label}</span>
        <span className="paper-folder-count">{count}</span>
      </button>
    );
  }

  const moveTargets = (folder: PaperFolder): MoveTarget[] => {
    const excluded = folderSubtreeIds(folder.id, folders);
    const targets = folders
      .filter((item) => !excluded.has(item.id))
      .map((item) => ({ id: item.id, label: folderPath(item.id, folders) }))
      .sort((left, right) => left.label.localeCompare(right.label, "zh-CN"));
    return [{ id: null, label: "根目录" }, ...targets];
  };

  return (
    <nav aria-label="试卷文件夹" className="card paper-folder-tree">
      <div className="paper-folder-head">
        <span>文件夹</span>
        <button
          type="button"
          className="paper-link-button"
          onClick={() => open({ kind: "create", parentId: current === "all" || current === "root" ? null : current })}
        >
          新建
        </button>
      </div>
      {fixedItem("all", "全部试卷", papers.length)}
      {fixedItem("root", "根目录", rootCount)}
      <div className="paper-folder-list">{renderLevel(null, 0)}</div>

      {dialog?.kind === "create" && (
        <NameDialog
          title="新建文件夹"
          label={dialog.parentId ? `位置：${folderPath(dialog.parentId, folders)}` : "位置：根目录"}
          initialValue=""
          submitLabel="新建"
          maxLength={FOLDER_NAME_MAX}
          pending={createFolder.isPending}
          error={createFolder.error ? describePaperError(createFolder.error) : null}
          onSubmit={(name) => createFolder.mutate({ name, parentId: dialog.parentId }, { onSuccess: close })}
          onCancel={close}
        />
      )}
      {dialog?.kind === "rename" && (
        <NameDialog
          title="重命名文件夹"
          label="文件夹名称"
          initialValue={dialog.folder.name}
          submitLabel="保存"
          maxLength={FOLDER_NAME_MAX}
          pending={updateFolder.isPending}
          error={updateFolder.error ? describePaperError(updateFolder.error) : null}
          onSubmit={(name) => updateFolder.mutate({ folderId: dialog.folder.id, body: { name } }, { onSuccess: close })}
          onCancel={close}
        />
      )}
      {dialog?.kind === "move" && (
        <MoveDialog
          title={`移动文件夹“${dialog.folder.name}”`}
          options={moveTargets(dialog.folder)}
          currentId={dialog.folder.parentId}
          pending={updateFolder.isPending}
          error={updateFolder.error ? describePaperError(updateFolder.error) : null}
          onSubmit={(parentId) =>
            updateFolder.mutate({ folderId: dialog.folder.id, body: { parentId } }, { onSuccess: close })
          }
          onCancel={close}
        />
      )}
      <ConfirmDialog
        open={dialog?.kind === "delete"}
        title="删除文件夹"
        description={dialog?.kind === "delete" ? `删除文件夹“${dialog.folder.name}”？只能删除空文件夹。` : undefined}
        confirmLabel="删除"
        tone="danger"
        pending={deleteFolder.isPending}
        error={deleteFolder.error ? describePaperError(deleteFolder.error) : null}
        onConfirm={() => {
          if (dialog?.kind !== "delete") return;
          const folderId = dialog.folder.id;
          deleteFolder.mutate(folderId, {
            onSuccess: () => {
              close();
              onFolderDeleted(folderId);
            },
          });
        }}
        onCancel={close}
      />
    </nav>
  );
}
