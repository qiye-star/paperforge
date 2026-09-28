/**
 * 题库的浮动操作条（09c §7.8，原 `BulkActions` 命令条）：有选中时从内容区底部升起——「已选 N 道 · 查看、排序」
 * （打开选题篮）｜「移动到…」（选中即移动）· 删除 · 主按钮「去组卷」｜× 取消选择。
 * 「新建文件夹」挪到目录栏「我的文件夹」的 ＋，列表 / 平铺切换挪到页头（`SegmentedControl`）。
 *
 * props-in / callbacks-out：不持有文件夹树、不持有选择、不取数——`folders`/`selected`/
 * `pending`/`error` 全部来自 `BankPage`（Task 12），移动/删除的**计数全部来自失效后的重新请求**
 * （规格 §1.4「乐观更新改为服务端权威」），这里不做任何本地加减、也不缓存服务端数字。
 *
 * 删除确认（09c 起是应用内 `ConfirmDialog`，标题 `DELETE_CONFIRM_TITLE`）与文案在这里：基础句照 Task 15 brief 逐字；
 * 所选卡片里有合并卡片（`sources.length > 1`，10f 合并组）时，在第一句「确定永久删除已选的 N 道题吗？」后面接一句
 * 「其中 M 道在题库里合并了多份来源，会一并删除，共 K 份。」（K = 所选卡片 `sources.length` 之和，
 * docs/rebuild/10f §四追加的「确认框写明共几份」）。`question_referenced`（题目被组卷/作业引用）
 * 这类错误不在这里翻译文案——由 `BankPage` 用 `bankErrors.ts` 的 `describeBankError` 把
 * `ApiError.code` 转成人话，再经 `error` prop 传进来，这里只管展示。
 *
 * `buildDeleteConfirmMessage` 单独导出：`SelectionBasket` 的「永久删除」是同一个破坏性动作
 * （旧实现两个入口共用同一个待确认的删除函数），复用这份文案计算，保证两个入口的确认文案与
 * 是否需要确认完全一致。
 */
import { Link } from "react-router";
import { FilePlus2, Trash2, X } from "lucide-react";
import type { components } from "@jianti/api-client";
import { CountUp, FloatingBar, Select, useConfirm } from "@jianti/ui";

export type BankQuestionOut = components["schemas"]["BankQuestionOut"];
export type QuestionFolderOut = components["schemas"]["QuestionFolderOut"];

export type BankView = "list" | "tiles";

/** 「未分类」不是一张真实的文件夹行，选中它要传 `folderId = null`。 */
const UNFILED_OPTION = "unfiled";

export const DELETE_CONFIRM_TITLE = "永久删除已选题目";

export interface SelectionBarProps {
  folders: QuestionFolderOut[];
  /** 按选入顺序的已选题目（与 `SelectionBasket` 的 `items` 同一份）。 */
  selected: BankQuestionOut[];
  /** 有移动/删除中的请求在路上——移动下拉与删除按钮一律禁用，防止连点。 */
  pending: boolean;
  /** `describeBankError` 已经翻译好的人话文案；没有错误时不传或传 `null`。 */
  error?: string | null;
  /** 选题篮是否开着（开关在页面）。 */
  basketOpen: boolean;
  onOpenBasket: () => void;
  /** 选中一个文件夹（`folderId`）或「未分类」（`null`）。 */
  onMove: (folderId: string | null) => void;
  /** 确认后才会调用，见文件头注释。 */
  onDelete: () => void;
  onClear: () => void;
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

export function SelectionBar({
  folders,
  selected,
  pending,
  error,
  basketOpen,
  onOpenBasket,
  onMove,
  onDelete,
  onClear,
}: SelectionBarProps) {
  const confirm = useConfirm();
  const moveOptions = [
    { value: UNFILED_OPTION, label: "未分类" },
    ...folders.map((folder) => ({
      value: folder.id,
      label: folderTrail(folder.id, folders)
        .map((item) => item.name)
        .join(" / "),
    })),
  ];

  async function handleDelete() {
    if (pending) return;
    if (
      await confirm({
        title: DELETE_CONFIRM_TITLE,
        message: buildDeleteConfirmMessage(selected),
        confirmLabel: "永久删除",
        tone: "danger",
      })
    ) {
      onDelete();
    }
  }

  return (
    <>
      <FloatingBar open={selected.length > 0} ariaLabel="已选题目操作" className="bank-selection-bar">
        <button type="button" className="question-basket-trigger" aria-expanded={basketOpen} onClick={onOpenBasket}>
          <span className="sel">
            已选 <b><CountUp value={selected.length} /></b> 道
          </span>
          <span className="linkish">查看、排序</span>
        </button>
        <i className="ui-floatbar-sep" aria-hidden="true" />
        <span className="move-selected">
          {/* value 恒为 null：选完回到「移动到…」占位，下一次还能选同一个目标 */}
          <Select
            variant="sm"
            value={null}
            placeholder="移动到…"
            ariaLabel={`移动 ${selected.length} 题到`}
            disabled={pending}
            options={moveOptions}
            searchable={moveOptions.length >= 8 ? "搜索文件夹" : false}
            onChange={(value) => onMove(value === UNFILED_OPTION ? null : value)}
          />
        </span>
        <button
          type="button"
          className="btn btn-ghost btn-sm bank-delete-selected"
          disabled={pending}
          onClick={() => void handleDelete()}
        >
          <Trash2 size={14} aria-hidden="true" /> 删除
        </button>
        <Link to={`/papers/new?ids=${selected.map((item) => item.id).join(",")}`} className="btn btn-primary btn-sm">
          <FilePlus2 size={14} aria-hidden="true" /> 去组卷
        </Link>
        <i className="ui-floatbar-sep" aria-hidden="true" />
        <button type="button" className="ui-icon-btn" aria-label="取消选择" onClick={onClear}>
          <X size={14} aria-hidden="true" />
        </button>
      </FloatingBar>
      {error ? (
        <p className="bank-notice error" role="alert" data-bulk-actions-error>
          {error}
        </p>
      ) : null}
    </>
  );
}
