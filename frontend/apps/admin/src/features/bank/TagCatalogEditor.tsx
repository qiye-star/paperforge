/**
 * 标签目录树编辑器（运营的平台目录 / 校管的合并视图共用，`scope` 只决定端点与哪些行可编辑）。
 * 学科 × 学段选择 → 树；每行：新增下级 / 同级、改名、上移下移、移到…、停用 / 恢复、删除（仅未被使用时）。
 * 平台标签在校管视图里只读（「平台标签」锁标记）。所有失败按错误码给中文提示；被使用的标签改名 / 删除失败时
 * 提示条给「改为停用」入口。
 */
import { useMemo, useState } from "react";
import { ArrowDown, ArrowUp, Lock, Plus, Trash2 } from "lucide-react";

import { educationStages, subjects } from "@jianti/domain";
import {
  useCreateTag,
  useDeleteTag,
  useTagCatalog,
  useUpdateTag,
  type TagCatalogItem,
  type TagCatalogPatch,
  type TagCatalogScope,
} from "@jianti/api-client";
import { ConfirmDialog, Dialog, EmptyState, PromptDialog, SegmentedControl, Select, SkeletonRows, useToast, type SelectOption } from "@jianti/ui";

import {
  ROOT_VALUE,
  buildTree,
  describeTagError,
  editableSiblings,
  flattenTree,
  parentChoices,
  reorderPatches,
  vocabularyNote,
  type DescribedTagError,
  type TagAction,
} from "./tagsModel";

type Stage = "primary" | "middle" | "high";

const STAGE_TABS = educationStages.map((stage) => ({ value: stage.value as Stage, label: stage.label as string }));
const SUBJECT_OPTIONS: SelectOption[] = subjects.map((name) => ({ value: name as string, label: name as string }));

type DialogState =
  | { kind: "add"; parentId: string | null; title: string }
  | { kind: "rename"; item: TagCatalogItem }
  | { kind: "move"; item: TagCatalogItem }
  | { kind: "delete"; item: TagCatalogItem };

interface Notice extends DescribedTagError {
  /** 出错的标签（「改为停用」作用于它）。 */
  itemId: string | null;
}

export function TagCatalogEditor({ scope }: { scope: TagCatalogScope }) {
  const toast = useToast();
  const ops = scope === "platform";
  const [subject, setSubject] = useState<string>("数学");
  const [stage, setStage] = useState<Stage>("middle");
  const [dialog, setDialog] = useState<DialogState | null>(null);
  const [moveTarget, setMoveTarget] = useState<string>(ROOT_VALUE);
  const [notice, setNotice] = useState<Notice | null>(null);
  const [busy, setBusy] = useState(false);

  const query = useTagCatalog(scope, { subject, stage });
  const create = useCreateTag(scope);
  const update = useUpdateTag(scope);
  const remove = useDeleteTag(scope);

  const items = useMemo(() => query.data?.items ?? [], [query.data]);
  const flat = useMemo(() => flattenTree(buildTree(items)), [items]);

  function fail(error: unknown, action: TagAction, itemId: string | null) {
    setNotice({ ...describeTagError(error, action), itemId });
  }

  async function run(action: TagAction, itemId: string | null, work: () => Promise<unknown>, done?: string) {
    setNotice(null);
    setBusy(true);
    try {
      await work();
      if (done) toast({ kind: "done", text: done });
    } catch (error) {
      fail(error, action, itemId);
    } finally {
      setBusy(false);
    }
  }

  function patch(id: string, body: TagCatalogPatch) {
    return update.mutateAsync({ id, body });
  }

  function submitAdd(name: string) {
    if (dialog?.kind !== "add") return;
    const parentId = dialog.parentId;
    setDialog(null);
    void run("create", null, () => create.mutateAsync({ subject, stage, name: name.trim(), parentId }), "已新增标签");
  }

  function submitRename(name: string) {
    if (dialog?.kind !== "rename") return;
    const { item } = dialog;
    setDialog(null);
    if (name.trim() === item.name) return;
    void run("rename", item.id, () => patch(item.id, { name: name.trim() }), "已改名");
  }

  function submitMove() {
    if (dialog?.kind !== "move") return;
    const { item } = dialog;
    setDialog(null);
    void run("move", item.id, () => patch(item.id, { parentId: moveTarget === ROOT_VALUE ? null : moveTarget }), "已调整上级");
  }

  function confirmDelete() {
    if (dialog?.kind !== "delete") return;
    const { item } = dialog;
    setDialog(null);
    void run("delete", item.id, () => remove.mutateAsync(item.id), `已删除「${item.name}」`);
  }

  function reorder(item: TagCatalogItem, direction: "up" | "down") {
    const patches = reorderPatches(editableSiblings(items, item), item.id, direction);
    if (patches.length === 0) return;
    void run("reorder", item.id, async () => {
      for (const entry of patches) await patch(entry.id, { sortOrder: entry.sortOrder });
    });
  }

  function toggleRetired(item: TagCatalogItem) {
    void run("retire", item.id, () => patch(item.id, { retired: !item.retired }), item.retired ? `已恢复「${item.name}」` : `已停用「${item.name}」`);
  }

  function openMove(item: TagCatalogItem) {
    setMoveTarget(item.parentId ?? ROOT_VALUE);
    setDialog({ kind: "move", item });
  }

  const moveItem = dialog?.kind === "move" ? dialog.item : null;
  const moveOptions: SelectOption[] = useMemo(
    () => (moveItem ? parentChoices(items, moveItem, !ops) : []),
    [items, moveItem, ops],
  );

  return (
    <section className="tags-editor" data-tag-scope={scope}>
      <p className="tags-vocab-note" data-vocab-note>
        {vocabularyNote(ops ? "ops" : "school")}
      </p>

      <div className="tags-toolbar">
        <Select variant="sm" ariaLabel="学科" value={subject} options={SUBJECT_OPTIONS} onChange={setSubject} />
        <SegmentedControl id={`tags-stage-${scope}`} ariaLabel="学段" value={stage} onChange={setStage} options={STAGE_TABS} />
        <button
          type="button"
          className="btn btn-small btn-primary tags-add-root"
          disabled={busy}
          onClick={() => setDialog({ kind: "add", parentId: null, title: ops ? "新增顶层平台标签" : "新增顶层本校标签" })}
        >
          <Plus size={13} aria-hidden="true" /> 新增顶层标签
        </button>
      </div>

      {notice ? (
        <div className="form-error tags-notice" role="alert" data-tag-notice>
          <span>{notice.message}</span>
          <span className="tags-notice-actions">
            {notice.offerRetire && notice.itemId ? (
              <button
                type="button"
                className="btn btn-small"
                data-offer-retire
                disabled={busy}
                onClick={() => {
                  const id = notice.itemId as string;
                  void run("retire", id, () => patch(id, { retired: true }), "已停用");
                }}
              >
                改为停用
              </button>
            ) : null}
            <button type="button" className="btn btn-small btn-ghost" onClick={() => setNotice(null)}>
              知道了
            </button>
          </span>
        </div>
      ) : null}

      {query.isError ? (
        <div className="form-error tags-notice" role="alert">
          <span>标签目录读取失败，请检查网络后重试。</span>
          <button type="button" className="btn btn-small" onClick={() => void query.refetch()}>
            重试
          </button>
        </div>
      ) : query.isPending ? (
        <SkeletonRows rows={5} variant="question" label="正在读取标签目录…" />
      ) : flat.length === 0 ? (
        <EmptyState
          title="这个学科学段下还没有目录标签"
          description={ops ? "点「新增顶层标签」建立平台目录；系统预置的标签始终可用，不在这里列出。" : "平台目录里没有这个学科学段的标签；你可以扩充本校自己的标签。"}
        />
      ) : (
        <ul className="tags-tree" aria-label="标签目录">
          {flat.map(({ item, depth }) => {
            const siblings = editableSiblings(items, item);
            const position = siblings.findIndex((entry) => entry.id === item.id);
            const editable = !item.readOnly;
            const inUse = item.usageCount > 0;
            const canAddChild = ops || editable;
            return (
              <li key={item.id} className={item.retired ? "tags-row is-retired" : "tags-row"} style={{ ["--depth" as string]: depth }} data-tag-id={item.id} data-tag-readonly={item.readOnly ? "" : undefined}>
                <span className="tags-name">
                  {item.readOnly ? <Lock size={13} aria-hidden="true" /> : null}
                  <span className="tags-name-text">{item.name}</span>
                  {item.readOnly ? <span className="tag line" data-platform-tag>平台标签</span> : null}
                  {!ops && editable ? <span className="tag info">本校</span> : null}
                  {item.retired ? <span className="pill gray">已停用</span> : null}
                  <span className="tags-usage" data-usage={item.id}>
                    {item.usageCount > 0 ? `${item.usageCount} 道题使用` : "未使用"}
                  </span>
                </span>
                <span className="tags-actions">
                  {canAddChild ? (
                    <button type="button" className="btn btn-small btn-ghost" disabled={busy} data-add-child={item.id} onClick={() => setDialog({ kind: "add", parentId: item.id, title: `在「${item.name}」下新增标签` })}>
                      <Plus size={13} aria-hidden="true" /> 下级
                    </button>
                  ) : null}
                  {editable ? (
                    <>
                      <button type="button" className="btn btn-small btn-ghost" disabled={busy} data-add-sibling={item.id} onClick={() => setDialog({ kind: "add", parentId: item.parentId ?? null, title: `新增与「${item.name}」同级的标签` })}>
                        <Plus size={13} aria-hidden="true" /> 同级
                      </button>
                      <button type="button" className="btn btn-small btn-ghost" disabled={busy} data-rename={item.id} onClick={() => setDialog({ kind: "rename", item })}>
                        改名
                      </button>
                      <button type="button" className="btn btn-small btn-ghost" aria-label={`上移「${item.name}」`} disabled={busy || position <= 0} data-move-up={item.id} onClick={() => reorder(item, "up")}>
                        <ArrowUp size={13} aria-hidden="true" />
                      </button>
                      <button type="button" className="btn btn-small btn-ghost" aria-label={`下移「${item.name}」`} disabled={busy || position < 0 || position >= siblings.length - 1} data-move-down={item.id} onClick={() => reorder(item, "down")}>
                        <ArrowDown size={13} aria-hidden="true" />
                      </button>
                      <button type="button" className="btn btn-small btn-ghost" disabled={busy} data-reparent={item.id} onClick={() => openMove(item)}>
                        移到…
                      </button>
                      <button type="button" className="btn btn-small btn-ghost" disabled={busy} data-toggle-retire={item.id} onClick={() => toggleRetired(item)}>
                        {item.retired ? "恢复" : "停用"}
                      </button>
                      <button
                        type="button"
                        className="btn btn-small btn-ghost"
                        disabled={busy || inUse}
                        title={inUse ? "已被题目使用，不能删除；可以停用" : undefined}
                        aria-label={`删除「${item.name}」`}
                        data-delete={item.id}
                        onClick={() => setDialog({ kind: "delete", item })}
                      >
                        <Trash2 size={13} aria-hidden="true" />
                      </button>
                    </>
                  ) : null}
                </span>
              </li>
            );
          })}
        </ul>
      )}

      <PromptDialog
        open={dialog?.kind === "add"}
        title={dialog?.kind === "add" ? dialog.title : "新增标签"}
        label="标签名称"
        placeholder="例如：二次函数"
        maxLength={40}
        confirmLabel="新增"
        onSubmit={submitAdd}
        onCancel={() => setDialog(null)}
      />
      <PromptDialog
        open={dialog?.kind === "rename"}
        title={dialog?.kind === "rename" ? `给「${dialog.item.name}」改名` : "改名"}
        label="新名称"
        defaultValue={dialog?.kind === "rename" ? dialog.item.name : ""}
        maxLength={40}
        confirmLabel="改名"
        onSubmit={submitRename}
        onCancel={() => setDialog(null)}
      />
      <Dialog
        open={dialog?.kind === "move"}
        onClose={() => setDialog(null)}
        title={moveItem ? `移动「${moveItem.name}」` : "移动标签"}
        size="sm"
        footer={
          <>
            <button type="button" className="btn" onClick={() => setDialog(null)}>
              取消
            </button>
            <button type="button" className="btn btn-primary" data-move-confirm onClick={submitMove}>
              移动
            </button>
          </>
        }
      >
        <div className="field">
          <span>新的上级</span>
          <Select ariaLabel="新的上级" value={moveTarget} options={moveOptions} searchable="搜索标签" onChange={setMoveTarget} />
        </div>
      </Dialog>
      <ConfirmDialog
        open={dialog?.kind === "delete"}
        title={dialog?.kind === "delete" ? `删除「${dialog.item.name}」？` : "删除标签"}
        message="只有从未被题目使用的标签才能删除；它的下级标签会变成顶层标签。不确定的话，改用「停用」更稳妥。"
        confirmLabel="删除"
        tone="danger"
        onConfirm={confirmDelete}
        onCancel={() => setDialog(null)}
      />
    </section>
  );
}
