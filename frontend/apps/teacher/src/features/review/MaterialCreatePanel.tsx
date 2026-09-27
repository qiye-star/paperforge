/**
 * 「设为共用材料」—— docs/rebuild/10d §三（`POST /documents/{id}/materials`）。
 *
 * **交互取舍**：不给左侧列表加多选模式（那会和「点题＝选中并定位」、键盘切题、筛选抢同一套点击语义），
 * 而是在右栏编辑器的操作条上放一个「设为共用材料」按钮：点开后列出**当前题所在节**的全部小题，
 * 当前题默认勾上，教师再勾上共用同一段材料的其余几道，正文可以先空着（建好后在材料面板里填），点「创建」。
 *
 * - 只列同一节的题（服务端要求成员同节）；已经属于别的材料的题可见但不可勾（先去那则材料里移出）。
 * - 按题号的自然顺序排列、也按这个顺序提交——数组顺序就是 `material_order`。
 *
 * props-in / callbacks-out：落库在容器里；本组件只管勾选与正文草稿。容器用 `key={section.id}` 挂载它。
 */

import { useState } from "react";
import { Layers, X } from "lucide-react";
import { typeLabels } from "@jianti/domain";

import type { ReviewQuestion, ReviewSection } from "./reviewMachine";

export interface MaterialCandidate {
  question: ReviewQuestion;
  /** 已经属于某则材料——可见、不可勾。 */
  inMaterial: boolean;
}

export interface MaterialCreatePanelProps {
  section: ReviewSection;
  /** 本节的全部小题（已按题号排好）。 */
  candidates: MaterialCandidate[];
  /** 默认勾上的题（当前选中的那道）。 */
  initialSelected: string[];
  busy?: boolean;
  onSubmit: (input: { content: string; questionIds: string[] }) => void;
  onCancel: () => void;
}

export function MaterialCreatePanel({
  section,
  candidates,
  initialSelected,
  busy = false,
  onSubmit,
  onCancel,
}: MaterialCreatePanelProps) {
  const selectable = new Set(candidates.filter((item) => !item.inMaterial).map((item) => item.question.id));
  const [picked, setPicked] = useState<string[]>(() => initialSelected.filter((id) => selectable.has(id)));
  const [content, setContent] = useState("");

  // 提交顺序＝候选的题号顺序（不是勾选的先后）；陈旧的勾选（题被别处并进了材料）自动剔除。
  const ordered = candidates
    .filter((item) => !item.inMaterial && picked.includes(item.question.id))
    .map((item) => item.question.id);

  const toggle = (questionId: string) =>
    setPicked((current) =>
      current.includes(questionId) ? current.filter((id) => id !== questionId) : [...current, questionId],
    );

  return (
    <section className="material-create-panel" aria-label="设为共用材料" data-material-create>
      <header className="material-create-head">
        <span className="field-label">
          <Layers size={13} /> 设为共用材料 · {section.label}
        </span>
        <button type="button" className="icon-btn" aria-label="取消" data-material-create-cancel onClick={onCancel}>
          <X size={14} />
        </button>
      </header>
      <p className="hint">勾选共用同一段材料的小题（同一节内）。材料正文可以先空着，建好后在材料面板里填。</p>

      <ul className="material-create-list">
        {candidates.map(({ question, inMaterial }) => (
          <li key={question.id}>
            <label className={inMaterial ? "disabled" : undefined} title={inMaterial ? "已在别的共用材料里，先去那则材料里移出" : undefined}>
              <input
                type="checkbox"
                data-material-candidate={question.id}
                disabled={inMaterial || busy}
                checked={!inMaterial && picked.includes(question.id)}
                onChange={() => toggle(question.id)}
              />
              <b>第 {question.number} 题</b>
              <small>{inMaterial ? "已在共用材料里" : typeLabels[question.type]}</small>
            </label>
          </li>
        ))}
      </ul>

      <label className="edit-field">
        <span>材料正文（可选）</span>
        <textarea
          aria-label="新材料正文"
          rows={4}
          value={content}
          onChange={(event) => setContent(event.target.value)}
        />
      </label>

      <div className="material-create-actions">
        <button
          type="button"
          className="btn btn-small btn-primary"
          data-material-create-submit
          disabled={ordered.length === 0 || busy}
          onClick={() => onSubmit({ content, questionIds: ordered })}
        >
          <Layers size={13} /> 创建（{ordered.length} 题）
        </button>
        <button type="button" className="btn btn-small" onClick={onCancel}>
          取消
        </button>
      </div>
    </section>
  );
}
