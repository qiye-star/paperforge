/**
 * 「管理常用评语」对话框（09c Dialog）：「单题评语 / 整卷评语」两个页签（SegmentedControl）。
 *
 * - 本人的模板：新增（输入框 +「添加」，回车提交）、就地改文字（「修改」→ 输入框，回车保存、Esc 取消且不关对话框）、
 *   删除（`useConfirm` 危险确认）。
 * - 内置预设只读，带「预设」标签，可「复制为我的」（= 以同样文字新建一条本人的）。
 * - 错误只按 `error.code` 给行内提示（`describeTemplateError`）：409 `duplicate_name` = 重名，422 `validation_failed` =
 *   超过 50 条或超过 200 字。成功用 Toast。
 * - 写操作之后只等 `@jianti/api-client` 的失效重取，不做本地修补。
 */
import {
  useCommentTemplates,
  useCreateCommentTemplate,
  useDeleteCommentTemplate,
  useUpdateCommentTemplate,
  type CommentTemplate,
  type CommentTemplateKind,
} from "@jianti/api-client";
import { Dialog, SegmentedControl, SkeletonRows, useConfirm, useToast } from "@jianti/ui";
import { useEffect, useRef, useState } from "react";

import { COMMENT_TEMPLATE_MAX_LENGTH, describeTemplateError, orderTemplates } from "./gradingModel";

export interface CommentTemplateManagerProps {
  open: boolean;
  initialKind: CommentTemplateKind;
  onClose: () => void;
}

export function CommentTemplateManager({ open, initialKind, onClose }: CommentTemplateManagerProps) {
  const [kind, setKind] = useState<CommentTemplateKind>(initialKind);
  useEffect(() => {
    if (open) setKind(initialKind);
  }, [open, initialKind]);

  return (
    <Dialog open={open} onClose={onClose} title="管理常用评语" size="md" className="grading-template-manager">
      <SegmentedControl<CommentTemplateKind>
        id="grading-template-kind"
        ariaLabel="评语类别"
        size="sm"
        value={kind}
        onChange={setKind}
        options={[
          { value: "question", label: "单题评语" },
          { value: "submission", label: "整卷评语" },
        ]}
      />
      {/* 换页签就换一套状态（输入框、错误提示）。 */}
      <TemplateKindPanel key={kind} kind={kind} />
    </Dialog>
  );
}

function TemplateKindPanel({ kind }: { kind: CommentTemplateKind }) {
  const query = useCommentTemplates(kind);
  const create = useCreateCommentTemplate();
  const toast = useToast();
  const [draft, setDraft] = useState("");
  const [addError, setAddError] = useState<string | null>(null);
  const [copyError, setCopyError] = useState<string | null>(null);

  const items = orderTemplates(query.data ?? []);
  const own = items.filter((item) => !item.builtin);
  const builtin = items.filter((item) => item.builtin);

  async function add() {
    const text = draft.trim();
    if (text === "" || create.isPending) return;
    setAddError(null);
    try {
      await create.mutateAsync({ kind, text });
      setDraft("");
      toast({ kind: "done", text: "已添加常用评语" });
    } catch (error) {
      setAddError(describeTemplateError(error));
    }
  }

  async function copy(item: CommentTemplate) {
    setCopyError(null);
    try {
      await create.mutateAsync({ kind, text: item.text });
      toast({ kind: "done", text: "已复制为我的常用评语" });
    } catch (error) {
      setCopyError(describeTemplateError(error));
    }
  }

  return (
    <div className="grading-template-panel" data-kind={kind}>
      <div className="grading-template-add">
        <input
          className="input"
          type="text"
          aria-label="新的常用评语"
          placeholder={kind === "question" ? "例如：步骤完整，注意书写规范" : "例如：整体完成得不错，继续保持"}
          maxLength={COMMENT_TEMPLATE_MAX_LENGTH}
          value={draft}
          onChange={(event) => {
            setDraft(event.target.value);
            setAddError(null);
          }}
          onKeyDown={(event) => {
            if (event.key === "Enter" && !event.nativeEvent.isComposing) {
              event.preventDefault();
              void add();
            }
          }}
        />
        <button
          type="button"
          className="btn btn-sm btn-primary"
          data-action="add-template"
          disabled={draft.trim() === "" || create.isPending}
          onClick={() => void add()}
        >
          添加
        </button>
      </div>
      {addError ? <p className="grading-template-error" role="alert" data-error="add">{addError}</p> : null}

      {query.isPending ? (
        <SkeletonRows rows={3} variant="doc" label="正在加载常用评语" />
      ) : query.isError ? (
        <p className="grading-template-error" role="alert">{describeTemplateError(query.error)}</p>
      ) : (
        <>
          <h3 className="grading-template-section">我的常用评语</h3>
          {own.length === 0 ? <p className="grading-template-empty muted">还没有，先在上面添加一条。</p> : null}
          <ul className="grading-template-rows" aria-label="我的常用评语">
            {own.map((item) => (
              <OwnTemplateRow key={item.id ?? item.text} item={item} />
            ))}
          </ul>
          {builtin.length > 0 ? (
            <>
              <h3 className="grading-template-section">预设</h3>
              {copyError ? <p className="grading-template-error" role="alert" data-error="copy">{copyError}</p> : null}
              <ul className="grading-template-rows" aria-label="预设评语">
                {builtin.map((item, index) => (
                  <li key={`builtin-${index}`} className="grading-template-row" data-builtin="true">
                    <span className="grading-template-text">{item.text}</span>
                    <span className="tag grading-template-builtin">预设</span>
                    <button
                      type="button"
                      className="btn btn-sm btn-ghost"
                      data-action="copy-template"
                      disabled={create.isPending}
                      onClick={() => void copy(item)}
                    >
                      复制为我的
                    </button>
                  </li>
                ))}
              </ul>
            </>
          ) : null}
        </>
      )}
    </div>
  );
}

function OwnTemplateRow({ item }: { item: CommentTemplate }) {
  const update = useUpdateCommentTemplate();
  const remove = useDeleteCommentTemplate();
  const confirm = useConfirm();
  const toast = useToast();
  const [editing, setEditing] = useState(false);
  const [text, setText] = useState(item.text);
  const [error, setError] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!editing) setText(item.text);
  }, [item.text, editing]);
  // 点「修改」后直接进入编辑。
  useEffect(() => {
    if (editing) inputRef.current?.focus();
  }, [editing]);

  async function save() {
    const next = text.trim();
    if (!item.id || update.isPending) return;
    if (next === "" || next === item.text) {
      setEditing(false);
      setError(null);
      return;
    }
    setError(null);
    try {
      await update.mutateAsync({ templateId: item.id, text: next });
      setEditing(false);
      toast({ kind: "done", text: "已保存" });
    } catch (caught) {
      setError(describeTemplateError(caught));
    }
  }

  async function destroy() {
    if (!item.id) return;
    const ok = await confirm({ title: "删除这条常用评语", message: item.text, confirmLabel: "删除", tone: "danger" });
    if (!ok) return;
    setError(null);
    try {
      await remove.mutateAsync(item.id);
      toast({ kind: "done", text: "已删除" });
    } catch (caught) {
      setError(describeTemplateError(caught));
    }
  }

  return (
    <li className="grading-template-row" data-template-id={item.id ?? ""}>
      {editing ? (
        <input
          className="input"
          type="text"
          aria-label="修改常用评语"
          maxLength={COMMENT_TEMPLATE_MAX_LENGTH}
          ref={inputRef}
          value={text}
          onChange={(event) => {
            setText(event.target.value);
            setError(null);
          }}
          onKeyDown={(event) => {
            if (event.key === "Enter" && !event.nativeEvent.isComposing) {
              event.preventDefault();
              void save();
            } else if (event.key === "Escape") {
              // 只取消编辑，不关对话框。
              event.preventDefault();
              event.stopPropagation();
              event.nativeEvent.stopImmediatePropagation();
              setEditing(false);
              setError(null);
            }
          }}
        />
      ) : (
        <span className="grading-template-text">{item.text}</span>
      )}
      <span className="grading-template-row-actions">
        {editing ? (
          <>
            <button type="button" className="btn btn-sm btn-primary" data-action="save-template" disabled={update.isPending} onClick={() => void save()}>
              保存
            </button>
            <button type="button" className="btn btn-sm btn-ghost" data-action="cancel-template" onClick={() => setEditing(false)}>
              取消
            </button>
          </>
        ) : (
          <>
            <button type="button" className="btn btn-sm btn-ghost" data-action="edit-template" onClick={() => setEditing(true)}>
              修改
            </button>
            <button type="button" className="btn btn-sm btn-ghost" data-action="delete-template" disabled={remove.isPending} onClick={() => void destroy()}>
              删除
            </button>
          </>
        )}
      </span>
      {error ? <p className="grading-template-error" role="alert" data-error="row">{error}</p> : null}
    </li>
  );
}
