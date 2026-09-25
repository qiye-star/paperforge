/**
 * 右侧题目编辑器 —— docs/plan/10 §3.1/§3.6、docs/rebuild/10 §2.4c。
 *
 * 一题的全部可编辑字段（题号/题型/题干/选项/答案/解析/分值/所属分节）、文本字段的 `MathText`
 * 预览、跨页 region 标签，以及标签选择器。字段编辑一律 dispatch `PATCH_QUESTION_FIELD`
 * （选项数组整体替换值），换节 dispatch `MOVE_QUESTION_TO_SECTION`——**本组件不做任何
 * 客户端题号冲突预检**，服务端的 (document, section, number) 唯一约束是权威（409 由上层内联展示）。
 *
 * **标签目录**（docs/rebuild/10 §2.4c）＝ `@jianti/domain` 的 `presetTags(subject, stage)`
 * （按**本节学科**推导，`stage` 由文档年级推）∪ 本租户已有标签（`useTags()`，`GET /tags`）。
 * 改节学科后，`section.subject` 变 → 预设侧**重新推导**（验收 27/37）；租户侧不随学科变，
 * 不需要重新请求。挂/摘标签按**名字**整体替换：先 dispatch `ADD_TAG`/`REMOVE_TAG` 改本地状态，
 * 再调 `useSetQuestionTags`（`PUT /questions/{id}/tags`）落库。
 *
 * props-in / callbacks-out：题目/分节/年级与 `dispatch` 从 props 进；标签的取数与落库走
 * api-client 的查询钩子（TanStack Query，不是 Context——双 Context 拆分是 T18 的事）。
 */

import { useState, type Dispatch } from "react";
import { Plus, Sparkles, Tag, X } from "lucide-react";
import { stageFromGrade, presetTags, typeLabels } from "@jianti/domain";
import { MathText } from "@jianti/ui";
import { useSetQuestionTags, useTags } from "@jianti/api-client";

import {
  type ReviewAction,
  type ReviewEditableField,
  type ReviewQuestion,
  type ReviewSection,
  type TagCatalogEntry,
} from "./reviewMachine";

export interface QuestionEditorProps {
  question: ReviewQuestion;
  /** 题目所属分节——决定标签目录的预设侧（学科）与「移动到分节」的当前值。 */
  section: ReviewSection;
  /** 全部分节——「移动到分节」下拉的候选。 */
  sections: ReviewSection[];
  /** 文档年级——`stageFromGrade` 推学段。 */
  grade: string | null;
  dispatch: Dispatch<ReviewAction>;
}

export function QuestionEditor({ question, section, sections, grade, dispatch }: QuestionEditorProps) {
  const { data: tenantTags = [] } = useTags();
  const setQuestionTags = useSetQuestionTags(question.id);
  const [newTag, setNewTag] = useState("");

  const patch = (field: ReviewEditableField, value: unknown) =>
    dispatch({ type: "PATCH_QUESTION_FIELD", questionId: question.id, field, value });

  // 标签目录的预设侧：随本节学科 + 文档学段重新推导（改学科即变）。
  const presets = presetTags(section.subject ?? "", stageFromGrade(grade));
  const catalog: TagCatalogEntry[] = [
    ...presets.map((name) => ({ name, isPreset: true })),
    ...tenantTags
      .map((tag) => tag.name)
      .filter((name) => !presets.includes(name))
      .map((name) => ({ name, isPreset: false })),
  ];
  const attached = new Set(question.tags);
  // 目录本身很短（预设几十 + 租户用过几十），不做人为截断——一旦截断，排在预设之后的
  // 租户标签可能被挤掉，"预设 ∪ 已有"的并集就看不全了。
  const suggestions = catalog.filter((entry) => !attached.has(entry.name));

  const attachTag = (name: string) => {
    const trimmed = name.trim();
    if (!trimmed || attached.has(trimmed)) return;
    dispatch({ type: "ADD_TAG", questionId: question.id, tag: trimmed });
    setQuestionTags.mutate([...question.tags, trimmed]);
  };
  const detachTag = (name: string) => {
    dispatch({ type: "REMOVE_TAG", questionId: question.id, tag: name });
    setQuestionTags.mutate(question.tags.filter((tag) => tag !== name));
  };

  const options = question.options ?? [];
  const showOptions = question.type === "single" || question.type === "multiple";

  return (
    <aside className="editor-panel">
      <div className="editor-head">
        <div className="editor-title">
          <span className="eyebrow">
            <Sparkles size={12} /> AI 提取结果
          </span>
          <h2>
            第 {question.number} 题 · {typeLabels[question.type]}
          </h2>
        </div>
        <div className="model-assessment">
          <span className={question.needsHumanReview ? "needs-review" : "clear"}>
            {question.needsHumanReview ? "需人工核查" : "模型明确"}
          </span>
          <span className="confidence-score">
            <b>{Math.round(question.confidence * 100)}%</b>
            <small>置信度</small>
          </span>
        </div>
      </div>

      <div className="two-fields">
        <label className="edit-field">
          <span>题号</span>
          <input
            type="text"
            aria-label="题号"
            value={question.number}
            onChange={(event) => patch("number", event.target.value)}
          />
        </label>
        <label className="edit-field">
          <span>分值</span>
          <input
            type="number"
            aria-label="分值"
            value={question.score}
            onChange={(event) => patch("score", event.target.value)}
          />
        </label>
      </div>

      <div className="two-fields">
        <label className="edit-field">
          <span>题型</span>
          <select
            aria-label="题型"
            value={question.type}
            onChange={(event) => patch("type", event.target.value)}
          >
            {Object.entries(typeLabels).map(([value, label]) => (
              <option key={value} value={value}>
                {label}
              </option>
            ))}
          </select>
        </label>
        <label className="edit-field">
          <span>所属分节</span>
          <select
            aria-label="所属分节"
            value={question.sectionId}
            onChange={(event) =>
              dispatch({
                type: "MOVE_QUESTION_TO_SECTION",
                questionId: question.id,
                sectionId: event.target.value,
              })
            }
          >
            {sections.map((item) => (
              <option key={item.id} value={item.id}>
                {item.label}
              </option>
            ))}
          </select>
        </label>
      </div>

      <label className="edit-field">
        <span>题干</span>
        <textarea
          aria-label="题干"
          rows={3}
          value={question.stem}
          onChange={(event) => patch("stem", event.target.value)}
        />
      </label>
      <div className="render-preview">
        <span className="render-preview-label">题干预览</span>
        {question.stem.trim() ? <MathText text={question.stem} /> : <em>暂无题干内容</em>}
      </div>

      {showOptions ? (
        <div className="option-editor">
          <span className="field-label">选项</span>
          {options.length === 0 ? (
            <p className="hint">本题还没有选项</p>
          ) : (
            options.map((option) => (
              <label key={option.key}>
                <b>{option.key}</b>
                <input
                  type="text"
                  aria-label={`选项 ${option.key}`}
                  value={option.content}
                  onChange={(event) =>
                    patch(
                      "options",
                      options.map((item) =>
                        item.key === option.key ? { ...item, content: event.target.value } : item,
                      ),
                    )
                  }
                />
              </label>
            ))
          )}
        </div>
      ) : null}

      <label className="edit-field">
        <span>答案</span>
        <textarea
          aria-label="答案"
          rows={2}
          value={question.answer}
          onChange={(event) => patch("answer", event.target.value)}
        />
      </label>
      <div className="render-preview">
        <span className="render-preview-label">答案预览</span>
        {question.answer.trim() ? <MathText text={question.answer} /> : <em>暂无答案</em>}
      </div>

      <label className="edit-field">
        <span>解析</span>
        <textarea
          aria-label="解析"
          rows={5}
          value={question.analysis}
          onChange={(event) => patch("analysis", event.target.value)}
        />
      </label>
      <div className="render-preview analysis-render-preview">
        <span className="render-preview-label">解析渲染预览</span>
        <div className="analysis-render-scroll" tabIndex={0}>
          {question.analysis.trim() ? <MathText text={question.analysis} /> : <em>暂无解析内容</em>}
        </div>
      </div>

      {/* 跨页 region 标签：每段标出页码，第一段（regions[0]）是主页面（题目的 page/bbox 取自它）。 */}
      <div className="cross-page-regions">
        <div className="region-label-head">
          <span>框选范围</span>
          <small>{question.regions.length ? `共 ${question.regions.length} 段` : "尚未框选"}</small>
        </div>
        <div className="region-chips">
          {question.regions.map((region, index) => (
            <button
              type="button"
              key={region.id}
              className={`region-chip${index === 0 ? " primary" : ""}`}
              onClick={() => dispatch({ type: "SET_CURRENT_PAGE", pageNumber: region.pageNumber })}
            >
              第 {region.pageNumber} 页
              {index === 0 ? <em className="region-primary-badge">主页</em> : null}
            </button>
          ))}
          {question.regions.length === 0 ? <p className="hint">本题还没有框选范围</p> : null}
        </div>
      </div>

      <div className="tag-editor">
        <span className="field-label">
          <Tag size={13} /> 标签
        </span>
        <div className="tag-list">
          {question.tags.map((tag) => (
            <button type="button" key={tag} onClick={() => detachTag(tag)}>
              {tag}
              <X size={11} />
            </button>
          ))}
          {question.tags.length === 0 ? <small className="hint">本题还没有标签</small> : null}
        </div>
        <div className="tag-suggestions">
          {suggestions.map((entry) => (
            <button type="button" key={entry.name} onClick={() => attachTag(entry.name)}>
              {entry.name}
              {!entry.isPreset ? <i>自定义</i> : null}
            </button>
          ))}
        </div>
        <div className="tag-input">
          <input
            type="text"
            aria-label="新标签"
            placeholder="输入新标签名，回车加入"
            value={newTag}
            onChange={(event) => setNewTag(event.target.value)}
            onKeyDown={(event) => {
              if (event.key !== "Enter") return;
              event.preventDefault();
              attachTag(newTag);
              setNewTag("");
            }}
          />
          <button
            type="button"
            aria-label="加入标签"
            onClick={() => {
              attachTag(newTag);
              setNewTag("");
            }}
          >
            <Plus size={14} />
          </button>
        </div>
      </div>
    </aside>
  );
}
