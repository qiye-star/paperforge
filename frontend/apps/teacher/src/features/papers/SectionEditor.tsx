/**
 * 板块编辑（Task 12，照 J-Builder 右栏「板块」）：纯 props-in / dispatch-out。
 *
 * - 板块行「{一、标题} · N 题 · 共 Y 分」+「编辑」展开：标题（1~40 字，空白不派发）、接受题型四个勾选（至少一个——
 *   只剩一个时那一项禁用）、默认分（`step=0.5`，非法不派发；改默认分**不回写**已有题目的分值，R4）；
 * - 「删除」只剩一个板块时禁用（条目并入相邻板块，见 reducer）；
 * - 「添加板块」（最多 12 个）、「按预设重排板块」（确认后 `resetSectionsToPreset`，R21：按题型重新分配、分值重置）、
 *   「保存为我的模板」（容器打开 `TemplateDialog`）。
 */
import { useState } from "react";
import {
  formatScore,
  sectionHeading,
  typeLabels,
  type DraftItem,
  type PaperSectionSettings,
  type QuestionType,
} from "@jianti/domain";

import { ConfirmDialog } from "../settings/shared/ConfirmDialog";
import type { PaperAction } from "./paperReducer";
import { parseScore } from "./builderModel";

/** 板块 1~12 个（全局约束）。 */
export const MAX_SECTIONS = 12;
const SECTION_TITLE_MAX = 40;
const QUESTION_TYPES = Object.keys(typeLabels) as QuestionType[];

export interface SectionEditorProps {
  sections: PaperSectionSettings[];
  items: DraftItem[];
  dispatch: (action: PaperAction) => void;
  onSaveAsTemplate: () => void;
}

function SectionFields({ section, dispatch }: { section: PaperSectionSettings; dispatch: SectionEditorProps["dispatch"] }) {
  const [title, setTitle] = useState(section.title);
  const [score, setScore] = useState(formatScore(section.defaultScore));
  const titleInvalid = title.trim() === "";
  const scoreInvalid = parseScore(score) === null;

  function toggleType(type: QuestionType, checked: boolean) {
    const next = checked
      ? QUESTION_TYPES.filter((candidate) => candidate === type || section.acceptedTypes.includes(candidate))
      : section.acceptedTypes.filter((candidate) => candidate !== type);
    if (next.length === 0) return;
    dispatch({ type: "updateSection", id: section.id, patch: { acceptedTypes: next } });
  }

  return (
    <div className="pb-section-fields">
      <label className="pb-field">
        <span>标题</span>
        <input
          aria-label="板块标题"
          className={`pb-input${titleInvalid ? " is-invalid" : ""}`}
          maxLength={SECTION_TITLE_MAX}
          aria-invalid={titleInvalid}
          value={title}
          onChange={(event) => {
            const value = event.target.value;
            setTitle(value);
            if (value.trim() !== "") dispatch({ type: "updateSection", id: section.id, patch: { title: value.trim() } });
          }}
        />
      </label>
      <fieldset className="pb-field pb-type-checks">
        <legend>接受题型</legend>
        {QUESTION_TYPES.map((type) => {
          const checked = section.acceptedTypes.includes(type);
          const last = checked && section.acceptedTypes.length === 1;
          return (
            <label key={type}>
              <input
                type="checkbox"
                checked={checked}
                disabled={last}
                onChange={(event) => toggleType(type, event.target.checked)}
              />
              {typeLabels[type]}
            </label>
          );
        })}
      </fieldset>
      <label className="pb-field">
        <span>默认分值</span>
        <input
          aria-label="默认分值"
          className={`pb-input pb-score-input${scoreInvalid ? " is-invalid" : ""}`}
          type="number"
          step={0.5}
          min={0}
          max={100}
          aria-invalid={scoreInvalid}
          value={score}
          onChange={(event) => {
            const value = event.target.value;
            setScore(value);
            const parsed = parseScore(value);
            if (parsed !== null) dispatch({ type: "updateSection", id: section.id, patch: { defaultScore: parsed } });
          }}
        />
      </label>
    </div>
  );
}

export function SectionEditor({ sections, items, dispatch, onSaveAsTemplate }: SectionEditorProps) {
  const [editingId, setEditingId] = useState<string | null>(null);
  const [confirmReset, setConfirmReset] = useState(false);

  return (
    <section className="pb-sections" aria-label="板块">
      <div className="pb-block-head">
        <b>板块</b>
        <button
          type="button"
          className="btn pb-btn-xs pb-btn-text"
          disabled={sections.length >= MAX_SECTIONS}
          onClick={() => dispatch({ type: "addSection" })}
        >
          添加板块
        </button>
      </div>
      {sections.map((section, index) => {
        const sectionItems = items.filter((item) => item.sectionId === section.id);
        const total = sectionItems.reduce((sum, item) => sum + Math.round(item.score * 2), 0) / 2;
        const editing = editingId === section.id;
        return (
          <div key={section.id} className={`pb-section${editing ? " is-editing" : ""}`}>
            <div className="pb-section-row">
              <span className="pb-section-summary">
                {sectionHeading(index, section.title)}
                <span className="pb-hint">{` · ${sectionItems.length} 题 · 共 ${formatScore(total)} 分`}</span>
              </span>
              <span className="pb-section-actions">
                <button
                  type="button"
                  className="btn pb-btn-xs pb-btn-text"
                  aria-expanded={editing}
                  onClick={() => setEditingId(editing ? null : section.id)}
                >
                  {editing ? "收起" : "编辑"}
                </button>
                <button
                  type="button"
                  className="btn pb-btn-xs pb-btn-text"
                  disabled={sections.length <= 1}
                  onClick={() => {
                    if (editing) setEditingId(null);
                    dispatch({ type: "removeSection", id: section.id });
                  }}
                >
                  删除
                </button>
              </span>
            </div>
            {editing ? <SectionFields section={section} dispatch={dispatch} /> : null}
          </div>
        );
      })}
      <div className="pb-section-footer">
        <button type="button" className="btn pb-btn-xs" onClick={() => setConfirmReset(true)}>
          按预设重排板块
        </button>
        <button type="button" className="btn pb-btn-xs" onClick={onSaveAsTemplate}>
          保存为我的模板
        </button>
      </div>
      <ConfirmDialog
        open={confirmReset}
        title="按预设重排板块"
        description="板块恢复成当前版式预设的默认结构，已选题目按题型重新分配，分值重置为各板块的初始分。"
        confirmLabel="重排"
        onConfirm={() => {
          setConfirmReset(false);
          dispatch({ type: "resetSectionsToPreset" });
        }}
        onCancel={() => setConfirmReset(false)}
      />
    </section>
  );
}
