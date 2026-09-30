/**
 * 「版式预设」下拉（Task 12，照 J-Builder 右栏 `.pick`）：「预设」四项 +「我的模板」（按试卷学科 / 学段，R22）。
 * 原生 `<select>` 放不下行尾「删除」，所以是按钮 + 弹出菜单。
 *
 * - 选预设 = `setPreset`（R21：只换版式，不动板块与题目）；选模板 = `applyTemplate`（换预设 + 用模板的板块结构等，
 *   题目按题型重新分配、分值重置）；
 * - 模板行尾「删除」确认后 `useDeletePaperTemplate`，错误按 `code` 翻译。
 */
import { useEffect, useRef, useState } from "react";
import { ChevronDown } from "lucide-react";
import { ConfirmDialog } from "@jianti/ui";
import {
  latestPresets,
  resolvePreset,
  type EducationStage,
  type FetchedPreset,
  type PaperPresetKey,
} from "@jianti/domain";

import { useDeletePaperTemplate, usePaperTemplates, type PaperTemplate } from "@jianti/api-client";

import { describePaperError } from "./paperErrors";

export interface LayoutPickerProps {
  subject: string;
  stage: EducationStage;
  presetKey: PaperPresetKey;
  /** 本卷记录的预设版本（缺省 = 1）；只用来显示当前版式的名字。 */
  presetVersion?: number;
  /** 已拉回来的预设版本；菜单列各预设的最新已发布版本，没有 = 内置 v1（阶段 14 D3）。 */
  presets?: readonly FetchedPreset[];
  /** 最近一次套用的「我的模板」名（界面状态，套用后再换预设就清掉）。 */
  templateName: string | null;
  onPickPreset: (key: PaperPresetKey) => void;
  onPickTemplate: (template: PaperTemplate) => void;
}

export function LayoutPicker({
  subject,
  stage,
  presetKey,
  presetVersion,
  presets,
  templateName,
  onPickPreset,
  onPickTemplate,
}: LayoutPickerProps) {
  const [open, setOpen] = useState(false);
  const [deleting, setDeleting] = useState<PaperTemplate | null>(null);
  const [error, setError] = useState<string | null>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  const templates = usePaperTemplates(subject, stage);
  const deleteTemplate = useDeletePaperTemplate();

  useEffect(() => {
    if (!open) return;
    function onPointerDown(event: MouseEvent) {
      if (!rootRef.current?.contains(event.target as Node)) setOpen(false);
    }
    function onKeyDown(event: KeyboardEvent) {
      if (event.key === "Escape") setOpen(false);
    }
    document.addEventListener("mousedown", onPointerDown);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [open]);

  const label = templateName ?? resolvePreset(presetKey, presetVersion, presets).name;
  const list = templates.data ?? [];

  return (
    <div className="pb-layout" ref={rootRef}>
      <button
        type="button"
        className="pb-layout-trigger"
        aria-label="版式预设"
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => setOpen((value) => !value)}
      >
        <span>{label}</span>
        <ChevronDown size={12} aria-hidden="true" />
      </button>
      {open ? (
        <div className="pb-layout-menu" role="menu">
          <div className="pb-layout-group">预设</div>
          {latestPresets(presets).map((preset) => (
            <button
              key={preset.key}
              type="button"
              role="menuitemradio"
              aria-checked={templateName === null && preset.key === presetKey}
              className="pb-layout-item"
              title={preset.description}
              onClick={() => {
                setOpen(false);
                onPickPreset(preset.key);
              }}
            >
              {preset.name}
            </button>
          ))}
          <div className="pb-layout-group">我的模板</div>
          {list.length === 0 ? <p className="pb-layout-empty">还没有保存过模板</p> : null}
          {list.map((template) => (
            <div key={template.id} className="pb-layout-row">
              <button
                type="button"
                role="menuitemradio"
                aria-checked={templateName === template.name}
                className="pb-layout-item"
                onClick={() => {
                  setOpen(false);
                  onPickTemplate(template);
                }}
              >
                {template.name}
              </button>
              <button
                type="button"
                className="btn pb-btn-xs pb-btn-text"
                onClick={() => {
                  setError(null);
                  setDeleting(template);
                }}
              >
                删除
              </button>
            </div>
          ))}
        </div>
      ) : null}
      <ConfirmDialog
        open={deleting !== null}
        title="删除模板"
        message={deleting ? `删除模板「${deleting.name}」？已组好的试卷不受影响。` : undefined}
        confirmLabel="删除"
        tone="danger"
        pending={deleteTemplate.isPending}
        error={error}
        onConfirm={() => {
          if (!deleting) return;
          deleteTemplate.mutate(deleting.id, {
            onSuccess: () => setDeleting(null),
            onError: (err) => setError(describePaperError(err)),
          });
        }}
        onCancel={() => setDeleting(null)}
      />
    </div>
  );
}
