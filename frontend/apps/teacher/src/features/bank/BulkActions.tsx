/**
 * 题库主区顶部的命令条：新建文件夹、（有选择时）移动到文件夹 / 删除、列表-平铺切换
 * （docs/rebuild/11 Task 15 brief + 控制者裁定 R-PAR10）。
 *
 * props-in / callbacks-out：不持有文件夹树、不持有选择、不取数——`folders`/`selected`/`view`/
 * `pending`/`error` 全部来自 `BankPage`（Task 12），移动/删除的**计数全部来自失效后的重新请求**
 * （规格 §1.4「乐观更新改为服务端权威」），这里不做任何本地加减、也不缓存服务端数字。
 *
 * 删除确认（`window.confirm`）与文案在这里：基础句照 Task 15 brief 逐字；所选卡片里有合并卡片
 * （`sources.length > 1`，10f 合并组）时，在第一句「确定永久删除已选的 N 道题吗？」后面接一句
 * 「其中 M 道在题库里合并了多份来源，会一并删除，共 K 份。」（K = 所选卡片 `sources.length` 之和，
 * docs/rebuild/10f §四追加的「确认框写明共几份」）。`question_referenced`（题目被组卷/作业引用）
 * 这类错误不在这里翻译文案——由 `BankPage` 用 `bankErrors.ts` 的 `describeBankError` 把
 * `ApiError.code` 转成人话，再经 `error` prop 传进来，这里只管展示。
 *
 * `buildDeleteConfirmMessage` 单独导出：`SelectionBasket` 的「永久删除」是同一个破坏性动作
 * （旧实现两个入口共用同一个待确认的删除函数），复用这份文案计算，保证两个入口的确认文案与
 * 是否需要确认完全一致。
 */
import type { ChangeEvent } from "react";
import { FolderOpen, FolderPlus, Grid2X2, List, Trash2 } from "lucide-react";
import type { components } from "@jianti/api-client";

export type BankQuestionOut = components["schemas"]["BankQuestionOut"];
export type QuestionFolderOut = components["schemas"]["QuestionFolderOut"];

export type BankView = "list" | "tiles";

/** 「未分类」不是一张真实的文件夹行，选中它要传 `folderId = null`。 */
const UNFILED_OPTION = "unfiled";

export interface BulkActionsProps {
  folders: QuestionFolderOut[];
  /** 按选入顺序的已选题目（与 `SelectionBasket` 的 `items` 同一份）。 */
  selected: BankQuestionOut[];
  view: BankView;
  /** 有移动/删除中的请求在路上——移动下拉与删除按钮一律禁用，防止连点。 */
  pending: boolean;
  /** `describeBankError` 已经翻译好的人话文案；没有错误时不传或传 `null`。 */
  error?: string | null;
  onCreateFolder: () => void;
  /** 选中一个文件夹（`folderId`）或「未分类」（`null`）。 */
  onMove: (folderId: string | null) => void;
  /** 确认后才会调用，见文件头注释。 */
  onDelete: () => void;
  onViewChange: (view: BankView) => void;
}

/**
 * 一个文件夹到根的路径（含自己），照旧 `components/QuestionBank.tsx::folderTrail` 移植：
 * 防环 + 最多 8 层（与文件夹深度上限一致）。
 */
function folderTrail(folderId: string, folders: QuestionFolderOut[]): QuestionFolderOut[] {
  const result: QuestionFolderOut[] = [];
  const visited = new Set<string>();
  let current = folders.find((folder) => folder.id === folderId);
  while (current && !visited.has(current.id) && result.length < 8) {
    visited.add(current.id);
    result.unshift(current);
    current = current.parentId ? folders.find((folder) => folder.id === current!.parentId) : undefined;
  }
  return result;
}

/** 「确定永久删除已选的 N 道题吗？」+ 合并卡片提示 + 不可撤销提示——Task 15 brief 原句。 */
export function buildDeleteConfirmMessage(selected: readonly BankQuestionOut[]): string {
  const mergedCards = selected.filter((question) => (question.sources?.length ?? 0) > 1);
  const mergedNote =
    mergedCards.length > 0
      ? `其中 ${mergedCards.length} 道在题库里合并了多份来源，会一并删除，共 ${mergedCards.reduce(
          (sum, question) => sum + (question.sources?.length ?? 0),
          0,
        )} 份。`
      : "";
  return `确定永久删除已选的 ${selected.length} 道题吗？${mergedNote}\n\n此操作无法撤销；原试卷仍会保留。`;
}

export function BulkActions({
  folders,
  selected,
  view,
  pending,
  error,
  onCreateFolder,
  onMove,
  onDelete,
  onViewChange,
}: BulkActionsProps) {
  function handleMoveChange(event: ChangeEvent<HTMLSelectElement>) {
    const value = event.target.value;
    event.target.value = "";
    if (value === "") return;
    onMove(value === UNFILED_OPTION ? null : value);
  }

  function handleDeleteClick() {
    if (pending) return;
    if (window.confirm(buildDeleteConfirmMessage(selected))) onDelete();
  }

  return (
    <>
      <div className="explorer-commandbar">
        <button type="button" onClick={onCreateFolder}>
          <FolderPlus size={15} /> 新建文件夹
        </button>
        {selected.length > 0 && (
          <label className="move-selected">
            <FolderOpen size={14} />
            <span>移动 {selected.length} 题到</span>
            <select defaultValue="" disabled={pending} onChange={handleMoveChange}>
              <option value="" disabled>
                选择文件夹
              </option>
              <option value={UNFILED_OPTION}>未分类</option>
              {folders.map((folder) => (
                <option key={folder.id} value={folder.id}>
                  {folderTrail(folder.id, folders)
                    .map((item) => item.name)
                    .join(" / ")}
                </option>
              ))}
            </select>
          </label>
        )}
        {selected.length > 0 && (
          <button type="button" className="bank-delete-selected" disabled={pending} onClick={handleDeleteClick}>
            <Trash2 size={14} /> 删除
          </button>
        )}
        <span className="commandbar-spacer" />
        <div className="view-switch" role="group" aria-label="题库视图">
          <button
            type="button"
            className={view === "list" ? "active" : ""}
            onClick={() => onViewChange("list")}
            title="列表"
          >
            <List size={15} />
          </button>
          <button
            type="button"
            className={view === "tiles" ? "active" : ""}
            onClick={() => onViewChange("tiles")}
            title="平铺"
          >
            <Grid2X2 size={14} />
          </button>
        </div>
      </div>
      {error ? (
        <p className="bank-notice error" role="alert" data-bulk-actions-error>
          {error}
        </p>
      ) : null}
    </>
  );
}
