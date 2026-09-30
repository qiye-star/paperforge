/**
 * 已选题列表（Task 12，照 J-Builder 右栏「已选 N 题」）：纯 props-in / dispatch-out。
 *
 * - 来源（`formatQuestionSource(sources[0])` +「另见 N 份」）**只在这里显示**，学生卷与解析卷都不印（决策 43）；
 * - 校本 / 平台公共题（`visibility`）标「校本」「公共」类别色徽标（14 D4；卷面不印，只在这里）；
 * - `inBank = false` 的条目标「已不在题库」（R8：已保存的卷允许原样保留，但新卷 / 保存时服务端会拒绝它）；
 * - 分值非法不派发、标红（`ScoreInput`）；板块下拉 = `setItemSection`（整组搬、分值按 R4 重算）；
 * - 上移 / 下移以单元（一道题或一整组材料题）在板块内移动，到边界禁用（R7）；
 * - 材料组缩进成组、带「阅读材料」标签；点行 = `selectQuestion`（预览滚到该题并出浮动工具条）。
 */
import { Select } from "@jianti/ui";
import { formatQuestionSource, type DraftItem, type PaperSectionSettings } from "@jianti/domain";

import type { BankQuestion } from "@jianti/api-client";

import { OriginBadge, stripLeadingQuestionNumber } from "../bank";
import { canMoveItem } from "./builderModel";
import type { PaperAction } from "./paperReducer";
import { ScoreInput } from "./ScoreInput";

export interface ItemListProps {
  items: DraftItem[];
  questions: Record<string, BankQuestion>;
  sections: PaperSectionSettings[];
  selectedQuestionId: string | null;
  /** 已不在题库的题（打开的卷里 `inBank = false`，或保存时服务端 `paper_question_unavailable` 点名的）。 */
  unavailableIds: ReadonlySet<string>;
  dispatch: (action: PaperAction) => void;
}

type Unit = { materialId: string | null; entries: { item: DraftItem; number: number }[] };

/** 相邻且同材料的条目并成一组（R7 保证同材料的小题连续）。 */
function toUnits(items: DraftItem[], questions: Record<string, BankQuestion>): Unit[] {
  const units: Unit[] = [];
  items.forEach((item, index) => {
    const materialId = questions[item.questionId]?.material?.id ?? null;
    const last = units[units.length - 1];
    const entry = { item, number: index + 1 };
    if (materialId && last && last.materialId === materialId) last.entries.push(entry);
    else units.push({ materialId, entries: [entry] });
  });
  return units;
}

function sourceLine(question: BankQuestion | undefined): string {
  const sources = question?.sources ?? [];
  const main = sources[0];
  if (!main) return "";
  const title = formatQuestionSource(main).title;
  return sources.length > 1 ? `${title} · 另见 ${sources.length - 1} 份` : title;
}

export function ItemList({ items, questions, sections, selectedQuestionId, unavailableIds, dispatch }: ItemListProps) {
  const units = toUnits(items, questions);

  function renderRow({ item, number }: Unit["entries"][number]) {
    const question = questions[item.questionId];
    const id = item.questionId;
    const selected = selectedQuestionId === id;
    const source = sourceLine(question);
    return (
      <div key={id} className={`pb-item${selected ? " is-selected" : ""}`} data-question-id={id}>
        <button type="button" className="pb-item-main" onClick={() => dispatch({ type: "selectQuestion", id })}>
          <span className="pb-item-no">{number}</span>
          <span className="pb-item-text">
            <span className="pb-item-stem">{stripLeadingQuestionNumber(question?.stem ?? "")}</span>
            <span className="pb-item-source">
              {question ? <OriginBadge visibility={question.visibility} className="pb-origin" /> : null}
              {source}
              {unavailableIds.has(id) ? <span className="pb-tag pb-tag-attention">已不在题库</span> : null}
            </span>
          </span>
        </button>
        <div className="pb-item-controls">
          <label className="pb-item-score">
            <ScoreInput value={item.score} onCommit={(score) => dispatch({ type: "setItemScore", id, score })} />
            <span>分</span>
          </label>
          <Select
            variant="sm"
            ariaLabel="所属板块"
            className="pb-select"
            value={item.sectionId}
            onChange={(sectionId) => dispatch({ type: "setItemSection", id, sectionId })}
            options={sections.map((section) => ({ value: section.id, label: section.title }))}
          />
          <button
            type="button"
            className="btn pb-btn-xs"
            disabled={!canMoveItem(items, questions, id, -1)}
            onClick={() => dispatch({ type: "moveItem", id, delta: -1 })}
          >
            上移
          </button>
          <button
            type="button"
            className="btn pb-btn-xs"
            disabled={!canMoveItem(items, questions, id, 1)}
            onClick={() => dispatch({ type: "moveItem", id, delta: 1 })}
          >
            下移
          </button>
          <button type="button" className="btn pb-btn-xs pb-btn-quiet" onClick={() => dispatch({ type: "removeItem", id })}>
            移除
          </button>
        </div>
      </div>
    );
  }

  return (
    <section className="pb-items" aria-label="已选题目">
      <div className="pb-block-head">
        <b>已选 {items.length} 题</b>
        <span className="pb-hint">来源只在这里显示，不印在卷上</span>
      </div>
      {items.length === 0 ? <p className="pb-empty">从左边的题库里加入题目。</p> : null}
      {units.map((unit) =>
        unit.materialId ? (
          <div key={`material-${unit.materialId}-${unit.entries[0]!.item.questionId}`} className="pb-item-group">
            <span className="pb-tag">阅读材料</span>
            {unit.entries.map(renderRow)}
          </div>
        ) : (
          renderRow(unit.entries[0]!)
        ),
      )}
    </section>
  );
}
