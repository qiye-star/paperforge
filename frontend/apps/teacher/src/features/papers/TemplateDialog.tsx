/**
 * 「保存为我的模板」（Task 12，D4/R22）：名称 → `POST /paper-templates`；重名 409 `duplicate_name` → 在对话框里问
 * 「已有同名模板，覆盖它？」→ 按名从 `usePaperTemplates(试卷学科, 试卷学段)` 找到那份的 id → `PUT`。
 * 模板只存可调项 `adjustables = {columns, showCandidateInfo, notice, sections}` + 预设键（R22），不存题目。
 * 错误只按 `code` 翻译（`describePaperError`）。骨架照 `settings/shared/ConfirmDialog.tsx`（`.delete-dialog-*`）。
 */
import { useEffect, useId, useRef, useState } from "react";
import { X } from "lucide-react";
import type { PaperSettings } from "@jianti/domain";

import {
  ApiError,
  useCreatePaperTemplate,
  usePaperTemplates,
  useReplacePaperTemplate,
  type PaperTemplate,
  type PaperTemplateRequest,
} from "@jianti/api-client";

import { describePaperError } from "./paperErrors";

const TEMPLATE_NAME_MAX = 60;
export const TEMPLATE_SAVED_NOTICE = "已保存为我的模板";

export interface TemplateDialogProps {
  settings: PaperSettings;
  onClose: () => void;
  onSaved: (message: string) => void;
}

function templateBody(name: string, settings: PaperSettings): PaperTemplateRequest {
  return {
    name,
    subject: settings.subject,
    stage: settings.stage,
    presetKey: settings.presetKey,
    adjustables: {
      columns: settings.columns,
      showCandidateInfo: settings.showCandidateInfo,
      notice: settings.notice,
      sections: settings.sections,
    },
  };
}

function findByName(templates: readonly PaperTemplate[] | undefined, name: string): PaperTemplate | undefined {
  const list = templates ?? [];
  return list.find((template) => template.name.trim() === name) ?? list.find((t) => t.name.trim().toLowerCase() === name.toLowerCase());
}

export function TemplateDialog({ settings, onClose, onSaved }: TemplateDialogProps) {
  const titleId = useId();
  const inputRef = useRef<HTMLInputElement>(null);
  const templates = usePaperTemplates(settings.subject, settings.stage);
  const createTemplate = useCreatePaperTemplate();
  const replaceTemplate = useReplacePaperTemplate();
  const [name, setName] = useState("");
  const [confirmOverwrite, setConfirmOverwrite] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const trimmed = name.trim();

  useEffect(() => {
    inputRef.current?.focus();
  }, []);

  async function create() {
    setPending(true);
    setError(null);
    try {
      await createTemplate.mutateAsync(templateBody(trimmed, settings));
      onSaved(TEMPLATE_SAVED_NOTICE);
    } catch (err) {
      if (err instanceof ApiError && err.code === "duplicate_name") setConfirmOverwrite(true);
      else setError(describePaperError(err));
    } finally {
      setPending(false);
    }
  }

  async function overwrite() {
    setPending(true);
    setError(null);
    try {
      // 列表可能还没加载 / 已经过期（别处刚建了同名的）：找不到就重取一次。
      const existing = findByName(templates.data, trimmed) ?? findByName((await templates.refetch()).data, trimmed);
      if (!existing) {
        setConfirmOverwrite(false);
        setError("没有找到同名模板，请换个名称再试");
        return;
      }
      await replaceTemplate.mutateAsync({ templateId: existing.id, body: templateBody(trimmed, settings) });
      onSaved(TEMPLATE_SAVED_NOTICE);
    } catch (err) {
      setError(describePaperError(err));
    } finally {
      setPending(false);
    }
  }

  return (
    <div
      className="delete-dialog-backdrop"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget && !pending) onClose();
      }}
    >
      <div className="card delete-dialog pb-dialog" role="dialog" aria-modal="true" aria-labelledby={titleId}>
        <button className="dialog-close" type="button" aria-label="关闭" disabled={pending} onClick={onClose}>
          <X size={16} />
        </button>
        <h2 id={titleId}>保存为我的模板</h2>
        <p className="pb-hint">保存版式、板块、注意事项、分栏与考生信息栏，不保存题目。</p>
        <form
          onSubmit={(event) => {
            event.preventDefault();
            if (trimmed && !pending && !confirmOverwrite) void create();
          }}
        >
          <label className="pb-field">
            <span>模板名称</span>
            <input
              ref={inputRef}
              aria-label="模板名称"
              className="pb-input"
              maxLength={TEMPLATE_NAME_MAX}
              value={name}
              disabled={pending}
              onChange={(event) => {
                setName(event.target.value);
                setConfirmOverwrite(false);
                setError(null);
              }}
            />
          </label>
          {confirmOverwrite ? <p className="pb-dialog-question">已有同名模板，覆盖它？</p> : null}
          {error ? (
            <p className="form-error" role="alert">
              {error}
            </p>
          ) : null}
          <div className="pb-dialog-actions">
            <button type="button" className="btn" disabled={pending} onClick={onClose}>
              取消
            </button>
            {confirmOverwrite ? (
              <button type="button" className="btn btn-primary" disabled={pending} onClick={() => void overwrite()}>
                覆盖
              </button>
            ) : (
              <button type="submit" className="btn btn-primary" disabled={!trimmed || pending}>
                保存
              </button>
            )}
          </div>
        </form>
      </div>
    </div>
  );
}
