/**
 * 组卷右栏「试卷设置」（Task 12，照 J-Builder 右栏；从 `PaperBuilderPage` 拆出，只是布局 + 派发）：
 * 版式预设 / 我的模板、分栏、考生信息栏、副标题、注意事项、板块、总分与智能补齐、已选题列表。
 * 教师可调项只有这些（全局约束），没有模板工作室的旋钮（决策 16）。
 */
import type { PaperTemplate, SmartFillResult } from "@jianti/api-client";
import type { PaperPresetKey } from "@jianti/domain";

import { ItemList } from "./ItemList";
import { LayoutPicker } from "./LayoutPicker";
import type { PaperAction, PaperDraft } from "./paperReducer";
import { SectionEditor } from "./SectionEditor";
import { SmartFillPanel } from "./SmartFillPanel";

const SUBTITLE_MAX = 300;
const NOTICE_MAX = 1000;

export interface BuilderSettingsProps {
  draft: PaperDraft;
  dispatch: (action: PaperAction) => void;
  templateName: string | null;
  onPickPreset: (key: PaperPresetKey) => void;
  onPickTemplate: (template: PaperTemplate) => void;
  onSaveAsTemplate: () => void;
  onSmartFill: (additions: SmartFillResult["additions"]) => void;
  unavailableIds: ReadonlySet<string>;
  /** 页内提示（「已保存为我的模板」、选中题目载入失败等）。 */
  notice: { kind: "success" | "error"; text: string } | null;
  onDismissNotice: () => void;
}

export function BuilderSettings({
  draft,
  dispatch,
  templateName,
  onPickPreset,
  onPickTemplate,
  onSaveAsTemplate,
  onSmartFill,
  unavailableIds,
  notice,
  onDismissNotice,
}: BuilderSettingsProps) {
  const { settings } = draft;
  return (
    <aside className="pb-card pb-settings" aria-label="试卷设置">
      <div className="pb-card-head">
        <b>试卷设置</b>
      </div>
      <div className="pb-card-scroll pb-settings-body">
        {notice ? (
          <div className={`pb-notice${notice.kind === "error" ? " is-error" : ""}`} role="status">
            <span>{notice.text}</span>
            <button type="button" className="btn pb-btn-xs pb-btn-text" onClick={onDismissNotice}>
              知道了
            </button>
          </div>
        ) : null}
        <div className="pb-settings-grid">
          <div className="pb-field">
            <span>版式预设</span>
            <LayoutPicker
              subject={settings.subject}
              stage={settings.stage}
              presetKey={settings.presetKey}
              presetVersion={settings.presetVersion}
              presets={draft.presets}
              templateName={templateName}
              onPickPreset={onPickPreset}
              onPickTemplate={onPickTemplate}
            />
          </div>
          <div className="pb-field">
            <span>分栏</span>
            <div className="pb-seg" role="group" aria-label="分栏">
              <button
                type="button"
                aria-pressed={settings.columns === 1}
                onClick={() => dispatch({ type: "setColumns", value: 1 })}
              >
                单栏
              </button>
              <button
                type="button"
                aria-pressed={settings.columns === 2}
                onClick={() => dispatch({ type: "setColumns", value: 2 })}
              >
                双栏
              </button>
            </div>
          </div>
        </div>
        <label className="pb-switch-row">
          <span>考生信息栏</span>
          <input
            type="checkbox"
            role="switch"
            className="pb-switch"
            checked={settings.showCandidateInfo}
            onChange={(event) => dispatch({ type: "setShowCandidateInfo", value: event.target.checked })}
          />
        </label>
        <label className="pb-field">
          <span>副标题</span>
          <input
            aria-label="副标题"
            className="pb-input"
            maxLength={SUBTITLE_MAX}
            value={draft.subtitle}
            onChange={(event) => dispatch({ type: "setSubtitle", value: event.target.value })}
          />
        </label>
        <label className="pb-field">
          <span>注意事项</span>
          <textarea
            aria-label="注意事项"
            className="pb-input pb-textarea"
            maxLength={NOTICE_MAX}
            rows={3}
            value={settings.notice}
            onChange={(event) => dispatch({ type: "setNotice", value: event.target.value })}
          />
        </label>
        <SectionEditor sections={settings.sections} items={draft.items} dispatch={dispatch} onSaveAsTemplate={onSaveAsTemplate} />
        <SmartFillPanel settings={settings} items={draft.items} onApply={onSmartFill} />
        <ItemList
          items={draft.items}
          questions={draft.questions}
          sections={settings.sections}
          selectedQuestionId={draft.selectedQuestionId}
          unavailableIds={unavailableIds}
          dispatch={dispatch}
        />
      </div>
    </aside>
  );
}
