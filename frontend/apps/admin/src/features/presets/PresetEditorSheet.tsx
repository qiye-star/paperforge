/**
 * 预设版本编辑侧拉面板：新建版本（以某个已有版本的定义为起点）或修改草稿。
 * 结构化表单：名称 / 说明 / 提示 / 紧凑 / 考生信息字段 / 板块列表；样式区按定义形状生成通用键值编辑
 * （数字、开关、文本三种），所以新增样式字段不需要改这里。服务端 422 的逐字段问题原样列在保存键上方。
 */
import { useMemo, useState } from "react";
import { Plus, Trash2 } from "lucide-react";

import { typeLabels } from "@jianti/domain";
import {
  useCreatePresetVersion,
  useUpdatePresetDraft,
  type PlatformPresetVersion,
} from "@jianti/api-client";
import { Checkbox, Sheet, useToast } from "@jianti/ui";

import { PresetStructurePreview } from "./PresetStructurePreview";
import {
  buildDefinition,
  describePresetError,
  formFromDefinition,
  newSection,
  seenStringValues,
  styleKindOf,
  type DescribedPresetError,
  type PresetForm,
  type SectionForm,
} from "./presetsModel";

export type EditorTarget =
  | { kind: "create"; presetKey: string; base: PlatformPresetVersion }
  | { kind: "edit"; version: PlatformPresetVersion };

interface EditorProps {
  target: EditorTarget | null;
  /** 全部版本：给字符串样式键提供「其它预设里出现过的取值」候选。 */
  allVersions: readonly PlatformPresetVersion[];
  onClose: () => void;
}

const TYPE_KEYS = Object.keys(typeLabels);

function FormBody({ target, allVersions, onClose }: { target: EditorTarget; allVersions: readonly PlatformPresetVersion[]; onClose: () => void }) {
  const toast = useToast();
  const create = useCreatePresetVersion();
  const update = useUpdatePresetDraft();
  const base = target.kind === "create" ? target.base : target.version;
  const presetKey = target.kind === "create" ? target.presetKey : target.version.key;
  const [form, setForm] = useState<PresetForm>(() => formFromDefinition(base.definition, target.kind === "edit" ? (base.note ?? "") : ""));
  const [problems, setProblems] = useState<string[]>([]);
  const [serverError, setServerError] = useState<DescribedPresetError | null>(null);
  const pending = create.isPending || update.isPending;

  // 预览随表单实时变化（构建失败时回落到起点定义）。
  const built = useMemo(() => buildDefinition(form, base.definition), [form, base.definition]);
  const previewDefinition = built.ok ? built.definition : base.definition;

  function patch(next: Partial<PresetForm>) {
    setProblems([]);
    setServerError(null);
    setForm((current) => ({ ...current, ...next }));
  }

  function patchSection(index: number, next: Partial<SectionForm>) {
    patch({ sections: form.sections.map((section, i) => (i === index ? { ...section, ...next } : section)) });
  }

  async function save() {
    const result = buildDefinition(form, base.definition);
    if (!result.ok) {
      setProblems(result.errors);
      return;
    }
    setProblems([]);
    setServerError(null);
    const note = form.note.trim() || null;
    try {
      if (target.kind === "create") {
        const created = await create.mutateAsync({ key: presetKey, body: { definition: result.definition, note } });
        toast({ kind: "done", text: `已创建第 ${created.version} 版草稿，发布后新建的试卷才会使用它` });
      } else {
        await update.mutateAsync({ key: presetKey, version: target.version.version, body: { definition: result.definition, note } });
        toast({ kind: "done", text: `已保存第 ${target.version.version} 版草稿` });
      }
      onClose();
    } catch (error) {
      setServerError(describePresetError(error));
    }
  }

  return (
    <>
      <div className="preset-editor" data-preset-editor>
        <p className="preset-editor-lead">
          {target.kind === "create"
            ? `以第 ${base.version} 版为起点新建「${base.definition.name}」的草稿版本。草稿发布前不影响任何试卷。`
            : `修改「${base.definition.name}」第 ${base.version} 版草稿。`}
        </p>

        <label className="field">
          <span>预设名称</span>
          <input className="input" aria-label="预设名称" value={form.name} onChange={(event) => patch({ name: event.target.value })} />
        </label>
        <label className="field">
          <span>说明</span>
          <input className="input" aria-label="预设说明" value={form.description} onChange={(event) => patch({ description: event.target.value })} />
        </label>
        <label className="field">
          <span>卷首提示</span>
          <textarea className="input preset-textarea" aria-label="卷首提示" rows={3} value={form.notice} onChange={(event) => patch({ notice: event.target.value })} />
        </label>
        <div className="preset-two">
          <label className="field">
            <span>考生信息栏字段（顿号分隔，留空则不显示）</span>
            <input className="input" aria-label="考生信息字段" value={form.infoFields} onChange={(event) => patch({ infoFields: event.target.value })} />
          </label>
          <div className="field">
            <span>排版</span>
            <Checkbox ariaLabel="紧凑排版" label="紧凑排版" checked={form.compact} onChange={(next) => patch({ compact: next })} />
          </div>
        </div>

        <fieldset className="preset-sections">
          <legend>板块</legend>
          {form.sections.map((section, index) => (
            <div key={index} className="preset-section-card" data-section-index={index}>
              <div className="preset-section-row">
                <label className="field">
                  <span>标识</span>
                  <input className="input" aria-label={`板块 ${index + 1} 标识`} value={section.id} onChange={(event) => patchSection(index, { id: event.target.value })} />
                </label>
                <label className="field">
                  <span>标题</span>
                  <input className="input" aria-label={`板块 ${index + 1} 标题`} value={section.title} onChange={(event) => patchSection(index, { title: event.target.value })} />
                </label>
                <label className="field">
                  <span>默认分值</span>
                  <input className="input" type="number" min={0} step="any" aria-label={`板块 ${index + 1} 默认分值`} value={section.defaultScore} onChange={(event) => patchSection(index, { defaultScore: event.target.value })} />
                </label>
                <button
                  type="button"
                  className="btn btn-small btn-ghost"
                  aria-label={`删除板块 ${index + 1}`}
                  onClick={() => patch({ sections: form.sections.filter((_, i) => i !== index) })}
                >
                  <Trash2 size={13} aria-hidden="true" />
                </button>
              </div>
              <div className="preset-types" role="group" aria-label={`板块 ${index + 1} 允许的题型`}>
                {TYPE_KEYS.map((type) => (
                  <Checkbox
                    key={type}
                    ariaLabel={`板块 ${index + 1} 允许${(typeLabels as Record<string, string>)[type]}`}
                    label={(typeLabels as Record<string, string>)[type]}
                    checked={section.acceptedTypes.includes(type)}
                    onChange={(next) =>
                      patchSection(index, { acceptedTypes: next ? [...section.acceptedTypes, type] : section.acceptedTypes.filter((item) => item !== type) })
                    }
                  />
                ))}
              </div>
              <label className="field">
                <span>逐题分值序列（顿号分隔，可留空）</span>
                <input className="input" aria-label={`板块 ${index + 1} 分值序列`} value={section.scoreSequence} onChange={(event) => patchSection(index, { scoreSequence: event.target.value })} />
              </label>
            </div>
          ))}
          <button type="button" className="btn btn-small" onClick={() => patch({ sections: [...form.sections, newSection(form.sections)] })}>
            <Plus size={13} aria-hidden="true" /> 添加板块
          </button>
        </fieldset>

        <fieldset className="preset-style" data-preset-style>
          <legend>样式（{Object.keys(base.definition.style).length} 项）</legend>
          <p className="preset-style-help">字段名与服务端的样式定义一致；数值单位、可选值以现有预设为准，取值不合法时保存会给出具体提示。</p>
          <div className="preset-style-grid">
            {Object.entries(base.definition.style).map(([key, original]) => {
              const kind = styleKindOf(original);
              const value = form.style[key];
              if (kind === "boolean") {
                return (
                  <div key={key} className="field preset-style-field" data-style-key={key}>
                    <span>{key}</span>
                    <Checkbox ariaLabel={`样式 ${key}`} label={value === true ? "开" : "关"} checked={value === true} onChange={(next) => patch({ style: { ...form.style, [key]: next } })} />
                  </div>
                );
              }
              const listId = kind === "string" ? `preset-seen-${key}` : undefined;
              return (
                <label key={key} className="field preset-style-field" data-style-key={key}>
                  <span>{key}</span>
                  <input
                    className="input"
                    type={kind === "number" ? "number" : "text"}
                    step={kind === "number" ? "any" : undefined}
                    list={listId}
                    aria-label={`样式 ${key}`}
                    value={String(value ?? "")}
                    onChange={(event) => patch({ style: { ...form.style, [key]: event.target.value } })}
                  />
                  {listId ? (
                    <datalist id={listId}>
                      {seenStringValues(allVersions, key).map((seen) => (
                        <option key={seen} value={seen} />
                      ))}
                    </datalist>
                  ) : null}
                </label>
              );
            })}
          </div>
        </fieldset>

        <label className="field">
          <span>版本备注（选填，写明这个版本改了什么）</span>
          <input className="input" aria-label="版本备注" maxLength={200} value={form.note} onChange={(event) => patch({ note: event.target.value })} />
        </label>

        <section className="preset-editor-preview">
          <h3>板块结构预览</h3>
          <PresetStructurePreview definition={previewDefinition} />
        </section>

        {problems.length > 0 ? (
          <ul className="form-error preset-problems" role="alert" data-preset-problems>
            {problems.map((problem) => (
              <li key={problem}>{problem}</li>
            ))}
          </ul>
        ) : null}
        {serverError ? (
          <div className="form-error preset-problems" role="alert" data-preset-server-error>
            <p>{serverError.message}</p>
            {serverError.fieldErrors.length > 0 ? (
              <ul>
                {serverError.fieldErrors.map((line) => (
                  <li key={line}>{line}</li>
                ))}
              </ul>
            ) : null}
          </div>
        ) : null}
      </div>
      <div className="preset-sheet-foot">
        <button type="button" className="btn" onClick={onClose}>
          取消
        </button>
        <button type="button" className="btn btn-primary" disabled={pending} data-preset-save onClick={() => void save()}>
          {pending ? "保存中…" : target.kind === "create" ? "创建草稿版本" : "保存草稿"}
        </button>
      </div>
    </>
  );
}

export function PresetEditorSheet({ target, allVersions, onClose }: EditorProps) {
  const identity = target ? (target.kind === "create" ? `create:${target.presetKey}:${target.base.version}` : `edit:${target.version.key}:${target.version.version}`) : "";
  return (
    <Sheet open={target !== null} onClose={onClose} width={680} minWidth={480} maxWidth={900} title={target?.kind === "edit" ? "修改草稿版本" : "新建预设版本"} className="preset-sheet">
      {target ? <FormBody key={identity} target={target} allVersions={allVersions} onClose={onClose} /> : null}
    </Sheet>
  );
}
