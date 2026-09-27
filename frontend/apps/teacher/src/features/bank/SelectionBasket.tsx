/**
 * 选题篮——收起时右下角触发器，展开是抽屉：按选入顺序列出已选题目，支持上移/下移（配合调用方用
 * `@jianti/domain` 的 `moveOrderedItem` 应用 `onMove(index, offset)`）、单条移除、清空、去组卷、
 * 永久删除（docs/rebuild/11 Task 15 brief + 控制者裁定 R-PAR10）。
 *
 * props-in / callbacks-out：选择状态（`items`，按选入顺序、跨页/跨筛选保留）与所有变更动作都在
 * `BankPage`（Task 12）。这里不持有选择本身，只持有「抽屉是否展开」这一个纯 UI 状态——收起/展开
 * 不影响任何服务端数据，属于规格 §1.4 允许本地即时反馈的那一类。
 *
 * `items` 为空时整个组件（触发器 + 抽屉）都不渲染，与旧 `components/QuestionBank.tsx`
 * 的 `{selected.length > 0 && …}` 行为一致。
 *
 * 「永久删除」与 `BulkActions` 的「删除」是同一个破坏性动作（旧实现里两个按钮共用同一个
 * `deleteSelectedQuestions()`，删除前都会确认）——这里复用 `BulkActions` 导出的
 * `buildDeleteConfirmMessage`，保证无论从哪个入口触发，确认文案（含合并卡片的 M/K 那一句）
 * 与是否确认过都完全一致，不会因为拆成两个组件就出现「篮子里删除不用确认」的退化。
 */
import { useState } from "react";
import { ArrowDown, ArrowUp, ChevronRight, FilePlus2, ShoppingBasket, Trash2, X } from "lucide-react";
import { Link } from "react-router";
import { MathText } from "@jianti/ui";
import { formatQuestionSource, typeLabels } from "@jianti/domain";

import { buildDeleteConfirmMessage, type BankQuestionOut } from "./BulkActions";

export interface SelectionBasketProps {
  /** 按选入顺序的已选题目；跨页/跨筛选保留，由 `BankPage` 持有。 */
  items: BankQuestionOut[];
  /** 上移（`offset=-1`）/ 下移（`offset=1`）第 `index` 条——签名照 `moveOrderedItem(items, index, offset)`。 */
  onMove: (index: number, offset: number) => void;
  onRemove: (id: string) => void;
  /** 「取消选择」。 */
  onClear: () => void;
  /** 「永久删除」——确认后才会调用，见文件头注释。 */
  onDelete: () => void;
}

/**
 * 一条已选题的文字：类型 · 原题号、题干、来源文档名。变式题（住在合成文档里）同题卡顶部的规则：不写「原题号」（那是
 * 合成文档里的序号）与合成文档名；篮子里没有单独的来源行，出处就写在这里——`formatQuestionSource` 的
 * 「AI 变式 · 由《2021答案》数学部分第 11 题生成」。
 */
function BasketItemText({ question }: { question: BankQuestionOut }) {
  const generated = question.document.origin === "generated";
  const own = question.sources?.[0];
  const source = generated ? (own ? formatQuestionSource(own).title : null) : question.document.documentName;
  return (
    <div>
      <span>
        {typeLabels[question.type]}
        {generated ? null : ` · 原题号 ${question.number}`}
      </span>
      <p>
        <MathText text={question.stem} />
      </p>
      {source ? <small>{source}</small> : null}
    </div>
  );
}

export function SelectionBasket({ items, onMove, onRemove, onClear, onDelete }: SelectionBasketProps) {
  const [open, setOpen] = useState(false);

  if (items.length === 0) return null;

  const paperHref = `/papers/new?ids=${items.map((item) => item.id).join(",")}`;

  function handlePermanentDelete() {
    if (window.confirm(buildDeleteConfirmMessage(items))) onDelete();
  }

  if (!open) {
    return (
      <button
        type="button"
        className="question-basket-trigger"
        aria-expanded="false"
        onClick={() => setOpen(true)}
      >
        <span>
          <ShoppingBasket size={20} />
          <b>{items.length}</b>
        </span>
        <i>
          <strong>已选 {items.length} 道</strong>
          <small>查看、排序</small>
        </i>
        <ChevronRight size={16} />
      </button>
    );
  }

  return (
    <>
      <button
        type="button"
        className="question-basket-backdrop"
        aria-label="收起选题篮"
        onClick={() => setOpen(false)}
      />
      <aside className="question-basket" aria-label="已选题目">
        <header>
          <div>
            <span>
              <ShoppingBasket size={18} />
            </span>
            <div>
              <strong>选题篮</strong>
              <small>共 {items.length} 道，使用箭头调整组卷顺序</small>
            </div>
          </div>
          <button type="button" aria-label="收起选题篮" onClick={() => setOpen(false)}>
            <X size={16} />
          </button>
        </header>
        <ol>
          {items.map((question, index) => (
            <li key={question.id}>
              <b>{index + 1}</b>
              <BasketItemText question={question} />
              <div className="basket-item-actions">
                <button
                  type="button"
                  aria-label={`上移第 ${index + 1} 题`}
                  disabled={index === 0}
                  onClick={() => onMove(index, -1)}
                >
                  <ArrowUp size={13} />
                </button>
                <button
                  type="button"
                  aria-label={`下移第 ${index + 1} 题`}
                  disabled={index === items.length - 1}
                  onClick={() => onMove(index, 1)}
                >
                  <ArrowDown size={13} />
                </button>
                <button
                  type="button"
                  className="danger"
                  aria-label={`移除第 ${index + 1} 题`}
                  onClick={() => onRemove(question.id)}
                >
                  <Trash2 size={13} />
                </button>
              </div>
            </li>
          ))}
        </ol>
        <footer>
          <div className="basket-destructive-actions">
            <button type="button" onClick={onClear}>
              取消选择
            </button>
            <button type="button" className="permanent-delete" onClick={handlePermanentDelete}>
              <Trash2 size={12} /> 永久删除
            </button>
          </div>
          <div>
            <Link to={paperHref} className="btn btn-primary">
              <FilePlus2 size={14} /> 去组卷
            </Link>
          </div>
        </footer>
      </aside>
    </>
  );
}
