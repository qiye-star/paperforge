/**
 * 待绑定图片的绑定面板 —— docs/rebuild/10e §四.1、§八.2.2（决策 31/32 修订/33/37）。
 *
 * 点页面上的橙色虚线框（或左栏「题图绑定」、漏题检查条、就绪提示条里的一条，或页面上一张从待绑定图片绑过来的图）时，
 * 右栏换成这个面板（与共用材料面板同一个位置、同一套「返回题目」）。
 *
 * **勾选清单**（决策 32 修订：短文图一般属于下面两题）：本节从「上一题」起、到「下一题」之后第 3 题为止（`choices`，
 * 容器用 `looseImageChoices` 算好）；默认勾「下一题 + 再下一题」（`initialSelection`，`looseImageDefaultSelection`），
 * `suggested` 的仍标「推荐」。点「绑定」才生效——
 *
 * - 「其他题…」按题号 / 分节 / 题干搜本卷全部题目，点一条是**加进**勾选（再点一次取消），不是立即绑定；加进来的题追加在
 *   清单末尾，取消勾选也留在那里。
 * - 主按钮「绑定到所选 N 题」：1 题 → 那道题的题图；≥ 2 题 → 服务端按共用材料保存（决策 37：都在同一则材料里就挂到那则
 *   材料，否则新建人工材料），面板写明「按共用材料保存，组卷时这张图只印一次」。所选题跨节时拦住（共用材料的成员必须同节）。
 * - 「设为已有共用材料的图」：本节有材料时才出现，点一则就绑到它（`{materialId}`）。
 * - 「忽略（不是题目内容）」：广告、装饰图——一键解除入库阻断。
 *
 * **已绑定**的图：预勾它当前所属的题（单题，或材料的全部成员），主按钮变「修改绑定」（→ `rebind`，勾选没变时禁用），
 * 另有「解除绑定」（→ `unbind`，回到待绑定）；「设为已有共用材料的图」同样走 `rebind`。**已忽略**的只有「撤销忽略」。
 *
 * props-in / callbacks-out：落库在容器（`ReviewPage`）里；本组件只管勾选、展开哪一块与搜索词。提交顺序＝卷面顺序
 * （`questions` 的顺序）。容器用 `key`（图 id + 状态 + 当前目标）挂载它：换一张图、状态变了、或重取回来目标变了都重置勾选。
 */

import { useState } from "react";
import { ArrowLeft, EyeOff, ImageIcon, Layers, Link2, Search, Undo2 } from "lucide-react";

import { CropPreview } from "./CropPreview";
import {
  materialExcerpt,
  type LooseImageChoice,
  type ReviewLooseImage,
  type ReviewLooseImageCandidate,
  type ReviewLooseImageReason,
  type ReviewMaterial,
  type ReviewQuestion,
  type ReviewSection,
} from "./reviewMachine";

export interface LooseImageQuestionOption {
  question: ReviewQuestion;
  sectionLabel: string;
}

/** 绑到哪里：所选的题（1 题＝题图，≥ 2 题＝共用材料的图），或本节一则已有材料。 */
export type LooseImageBindTarget =
  | { kind: "questions"; questionIds: string[] }
  | { kind: "material"; materialId: string };

export interface LooseImagePanelProps {
  image: ReviewLooseImage;
  /** 图所在页的整页图（裁剪预览用）；拿不到时不画预览。 */
  pageImageUrl: string | null;
  /** 勾选清单（`looseImageChoices`，顺序即展示顺序）。 */
  choices: LooseImageChoice[];
  /** 挂载时预勾的题（`looseImageDefaultSelection`：已绑定＝当前所属的题，待绑定＝下一题 + 再下一题）。 */
  initialSelection: string[];
  /** 本卷全部题目，**卷面顺序**（`questionsInPaperOrder`）——「其他题…」的搜索范围，也是提交顺序。 */
  questions: LooseImageQuestionOption[];
  /** 图所在的节（「设为已有共用材料的图」只能选本节的）；判断不出为 `null`。 */
  section: ReviewSection | null;
  /** 本节已有的共用材料。 */
  sectionMaterials: ReviewMaterial[];
  /** `bound` 时绑定目标的说明（「第 11 题」/「第 11、12 题」/「共用材料」，`looseImageTargetLabel`）。 */
  boundLabel: string | null;
  /** 有请求在路上——按钮一律禁用。 */
  busy?: boolean;
  /** 待绑定的图：绑定（`bind`）。 */
  onBind: (target: LooseImageBindTarget) => void;
  /** 已绑定的图：修改绑定（`rebind`，原子）。 */
  onRebind: (target: LooseImageBindTarget) => void;
  onIgnore: () => void;
  /** 「解除绑定」/「撤销忽略」。 */
  onUnbind: () => void;
  onClose: () => void;
}

/** 为什么这张图没有自动归属（`reason`）——只作说明，不参与判断。 */
const REASON_LABELS: Record<ReviewLooseImageReason, string> = {
  after_answer: "它在上一题的答案与解析之后、下一题题号之前",
  cued_next_stem: "它在上一题之后，而下一题的题干提到了图或材料",
  section_leading: "它在本节第一道题之前",
};

const RELATION_LABELS: Record<ReviewLooseImageCandidate["relation"], string> = {
  after: "下一题",
  before: "上一题",
};

/** 「其他题…」一次最多列多少条——再多就该让教师多敲几个字了。 */
const SEARCH_LIMIT = 30;

function matchesQuery(option: LooseImageQuestionOption, query: string): boolean {
  if (!query) return true;
  const needle = query.toLowerCase();
  return (
    option.question.number.trim().toLowerCase() === needle ||
    option.question.number.toLowerCase().includes(needle) ||
    option.sectionLabel.toLowerCase().includes(needle) ||
    option.question.stem.toLowerCase().includes(needle)
  );
}

function sameIds(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  const set = new Set(a);
  return b.every((id) => set.has(id));
}

type Expanded = "none" | "other" | "material";

export function LooseImagePanel({
  image,
  pageImageUrl,
  choices,
  initialSelection,
  questions,
  section,
  sectionMaterials,
  boundLabel,
  busy = false,
  onBind,
  onRebind,
  onIgnore,
  onUnbind,
  onClose,
}: LooseImagePanelProps) {
  const [expanded, setExpanded] = useState<Expanded>("none");
  const [query, setQuery] = useState("");
  const [selected, setSelected] = useState<string[]>(() => [...initialSelection]);
  // 清单之外加进来的题（「其他题…」、或已绑定的图当前所属却不在清单里的）：取消勾选也留在清单里，免得再搜一次。
  const inChoices = new Set(choices.map((choice) => choice.question.id));
  const [added, setAdded] = useState<string[]>(() => initialSelection.filter((id) => !inChoices.has(id)));

  const bound = image.status === "bound";
  const optionOf = new Map(questions.map((option) => [option.question.id, option]));
  const extraRows = questions.filter((option) => added.includes(option.question.id) && !inChoices.has(option.question.id));
  // 提交顺序＝卷面顺序（服务端按它排材料成员）。
  const orderedSelected = questions.filter((option) => selected.includes(option.question.id)).map((option) => option.question.id);
  const count = orderedSelected.length;
  const sectionIds = new Set(orderedSelected.map((id) => optionOf.get(id)?.question.sectionId));
  const crossSection = count >= 2 && sectionIds.size > 1;
  const unchanged = bound && sameIds(orderedSelected, initialSelection);
  const canSubmit = count > 0 && !crossSection && !unchanged && !busy;

  const toggle = (questionId: string) =>
    setSelected((current) =>
      current.includes(questionId) ? current.filter((id) => id !== questionId) : [...current, questionId],
    );
  const addFromSearch = (questionId: string) => {
    if (!inChoices.has(questionId) && !added.includes(questionId)) setAdded((current) => [...current, questionId]);
    toggle(questionId);
  };
  const toggleExpanded = (target: Expanded) => setExpanded((current) => (current === target ? "none" : target));
  const submit = (target: LooseImageBindTarget) => (bound ? onRebind(target) : onBind(target));

  const trimmedQuery = query.trim();
  const searchResults = questions.filter((option) => matchesQuery(option, trimmedQuery)).slice(0, SEARCH_LIMIT);

  const renderRow = (question: ReviewQuestion, relation: LooseImageChoice["relation"], suggested: boolean) => {
    const checked = selected.includes(question.id);
    const otherSection = section !== null && question.sectionId !== section.id;
    return (
      <li key={question.id}>
        <label className={checked ? "checked" : undefined} data-loose-relation={relation ?? undefined}>
          <input
            type="checkbox"
            data-loose-choice={question.id}
            checked={checked}
            disabled={busy}
            onChange={() => toggle(question.id)}
          />
          <b>第 {question.number.trim()} 题</b>
          {relation ? <small>（{RELATION_LABELS[relation]}）</small> : null}
          {otherSection ? <small>{optionOf.get(question.id)?.sectionLabel ?? "别的节"}</small> : null}
          <span className="loose-choice-excerpt">{materialExcerpt(question.stem, 14)}</span>
          {suggested ? (
            <em className="loose-suggested" data-loose-suggested>
              推荐
            </em>
          ) : null}
        </label>
      </li>
    );
  };

  const statusLabel = image.status === "pending" ? "待绑定图片" : image.status === "ignored" ? "已忽略的图片" : "已绑定的图片";

  return (
    <aside className="editor-panel loose-image-panel" aria-label="待绑定图片" data-loose-image-panel={image.id}>
      <div className="material-editor-head">
        <button type="button" className="btn btn-small" data-loose-close onClick={onClose}>
          <ArrowLeft size={13} /> 返回题目
        </button>
        <div className="material-editor-title loose-image-title">
          <span className="eyebrow">
            <ImageIcon size={12} /> {statusLabel}
          </span>
          <h2>第 {image.pageNumber} 页的一张图</h2>
          <small>{REASON_LABELS[image.reason] ?? "位置不确定"}，没有自动归到任何一题。</small>
        </div>
      </div>

      {pageImageUrl ? (
        <div className="loose-image-preview">
          <CropPreview bbox={image.bbox} imageUrl={pageImageUrl} />
        </div>
      ) : null}

      {image.status === "ignored" ? (
        <div className="loose-image-section">
          <p className="hint loose-image-status">这张图已被忽略（不是题目内容），不会进入题库，也不再阻断入库。</p>
          <button type="button" className="btn btn-small" data-loose-unbind disabled={busy} onClick={onUnbind}>
            <Undo2 size={13} /> 撤销忽略
          </button>
        </div>
      ) : (
        <>
          {bound ? (
            <p className="hint loose-image-status loose-image-section" data-loose-bound-label>
              这张图已绑定到{boundLabel ?? "别处"}{image.boundMaterialId ? "（共用材料的图）" : ""}。
            </p>
          ) : null}

          <div className="loose-image-section">
            <span className="field-label">{bound ? "改绑到哪几道题？" : "它属于哪几道题？"}</span>
            {choices.length === 0 && extraRows.length === 0 ? (
              <p className="hint">没有相邻的题目，请用「其他题…」查找。</p>
            ) : (
              <ul className="loose-choices">
                {choices.map((choice) => renderRow(choice.question, choice.relation, choice.suggested))}
                {extraRows.map((option) => renderRow(option.question, null, false))}
              </ul>
            )}
            <div className="loose-bind-actions">
              <button
                type="button"
                className="btn btn-small btn-primary"
                data-loose-bind-selected
                disabled={!canSubmit}
                onClick={() => submit({ kind: "questions", questionIds: orderedSelected })}
              >
                <Link2 size={13} /> {bound ? "修改绑定" : `绑定到所选 ${count} 题`}
              </button>
              {crossSection ? (
                <small className="loose-bind-warning" data-loose-cross-section>
                  所选题不在同一节，不能按共用材料保存——请只勾同一节的题。
                </small>
              ) : count >= 2 ? (
                <small className="loose-material-note" data-loose-material-note>
                  按共用材料保存，组卷时这张图只印一次
                </small>
              ) : null}
            </div>
          </div>

          <div className="loose-image-section">
            <button
              type="button"
              className="loose-image-toggle"
              aria-expanded={expanded === "other"}
              data-loose-other
              onClick={() => toggleExpanded("other")}
            >
              <Search size={12} /> 其他题…
            </button>
            {expanded === "other" ? (
              <div className="loose-image-search">
                <input
                  type="search"
                  aria-label="搜索题目"
                  placeholder="题号、分节或题干里的字"
                  value={query}
                  onChange={(event) => setQuery(event.target.value)}
                />
                {searchResults.length === 0 ? (
                  <p className="hint">没有找到匹配的题目</p>
                ) : (
                  <ul className="loose-search-results">
                    {searchResults.map(({ question, sectionLabel }) => {
                      const picked = selected.includes(question.id);
                      return (
                        <li key={question.id}>
                          <button
                            type="button"
                            data-loose-search-result={question.id}
                            aria-pressed={picked}
                            disabled={busy}
                            onClick={() => addFromSearch(question.id)}
                          >
                            <b>第 {question.number.trim()} 题</b>
                            <small>{sectionLabel}</small>
                            <span>{materialExcerpt(question.stem, 18)}</span>
                            <em>{picked ? "已勾选" : "加入"}</em>
                          </button>
                        </li>
                      );
                    })}
                  </ul>
                )}
              </div>
            ) : null}
          </div>

          {section && sectionMaterials.length > 0 ? (
            <div className="loose-image-section">
              <button
                type="button"
                className="loose-image-toggle"
                aria-expanded={expanded === "material"}
                data-loose-material
                onClick={() => toggleExpanded("material")}
              >
                <Layers size={12} /> 设为已有共用材料的图
              </button>
              {expanded === "material" ? (
                <div className="loose-image-material">
                  <span className="field-label">绑到本节已有的共用材料</span>
                  <ul className="loose-material-list">
                    {sectionMaterials.map((material) => {
                      const current = bound && image.boundMaterialId === material.id;
                      return (
                        <li key={material.id}>
                          <button
                            type="button"
                            data-loose-bind-material={material.id}
                            disabled={busy || current}
                            onClick={() => submit({ kind: "material", materialId: material.id })}
                          >
                            <b>材料 · {material.questionIds.length} 题</b>
                            <span>{materialExcerpt(material.content)}</span>
                            {current ? <em>当前</em> : null}
                          </button>
                        </li>
                      );
                    })}
                  </ul>
                </div>
              ) : null}
            </div>
          ) : null}

          {bound ? (
            <div className="loose-image-danger">
              <button type="button" className="btn btn-small" data-loose-unbind disabled={busy} onClick={onUnbind}>
                <Undo2 size={13} /> 解除绑定
              </button>
              <small>图片回到待绑定，绑定建出的那张图会删掉。</small>
            </div>
          ) : (
            <div className="loose-image-danger">
              <button type="button" className="btn btn-small" data-loose-ignore disabled={busy} onClick={onIgnore}>
                <EyeOff size={13} /> 忽略（不是题目内容）
              </button>
              <small>广告、装饰图之类。忽略后不再阻断入库，可以撤销。</small>
            </div>
          )}
        </>
      )}
    </aside>
  );
}
