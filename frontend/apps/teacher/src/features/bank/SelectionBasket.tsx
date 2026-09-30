/**
 * 选题篮——右侧滑入的面板（09c §7.8：`Sheet`，420px，可拖宽）：按选入顺序列出已选题目，支持上移/下移（配合调用方用
 * `@jianti/domain` 的 `moveOrderedItem` 应用 `onMove(index, offset)`，行的位置变化由 `AnimatedItem` 的 layout 动画带过去）、
 * 单条移除、清空、去组卷、永久删除（docs/rebuild/11 Task 15 brief + 控制者裁定 R-PAR10）。
 *
 * props-in / callbacks-out：选择状态（`items`，按选入顺序、跨页/跨筛选保留）、抽屉开关（`open`）与所有变更动作都在
 * `BankPage`。触发按钮（「已选 N 道 · 查看、排序」）在浮动操作条 `SelectionBar` 里。
 *
 * `items` 为空时面板不显示（与旧 `components/QuestionBank.tsx` 的 `{selected.length > 0 && …}` 行为一致）。
 *
 * 「永久删除」与 `SelectionBar` 的「删除」是同一个破坏性动作（旧实现里两个按钮共用同一个
 * `deleteSelectedQuestions()`，删除前都会确认）——这里复用 `SelectionBar` 导出的 `DELETE_CONFIRM_TITLE` 与
 * `buildDeleteConfirmMessage`，保证无论从哪个入口触发，确认文案（含合并卡片的 M/K 那一句）
 * 与是否确认过都完全一致，不会因为拆成两个组件就出现「篮子里删除不用确认」的退化。
 */
import { ArrowDown, ArrowUp, FilePlus2, Trash2, X } from "lucide-react";
import { Link } from "react-router";
import { AnimatedItem, AnimatedList, MathText, Sheet, useConfirm } from "@jianti/ui";
import { formatQuestionSource, formatVariationSource, typeLabels } from "@jianti/domain";

import { OriginBadge } from "./OriginBadge";
import { DELETE_CONFIRM_TITLE, buildDeleteConfirmMessage, type BankQuestionOut } from "./SelectionBar";

export interface SelectionBasketProps {
  /** 面板是否展开（开关在页面）。 */
  open: boolean;
  onClose: () => void;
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
 * 「变式 · 源自《2021答案》第 11 题」（父题已删除时退回「变式 · 源自《…》」）。
 */
function BasketItemText({ question }: { question: BankQuestionOut }) {
  const generated = question.document.origin === "generated";
  const own = question.sources?.[0];
  const source = !generated
    ? question.document.documentName
    : own?.generatedFrom
      ? formatQuestionSource(own).title
      : formatVariationSource(own?.documentName ?? question.document.documentName);
  return (
    <div className="basket-item-main">
      <span className="basket-item-meta">
        {typeLabels[question.type]}
        {generated ? null : ` · 原题号 ${question.number}`}
        <OriginBadge visibility={question.visibility} />
      </span>
      <p>
        <MathText text={question.stem} />
      </p>
      <small>{source}</small>
    </div>
  );
}

export function SelectionBasket({ open, onClose, items, onMove, onRemove, onClear, onDelete }: SelectionBasketProps) {
  const confirm = useConfirm();
  // 平台公共题在题库里只读：篮子里有公共题时不给「永久删除」（服务端对公共题的删除一律 404）。
  const canDelete = !items.some((item) => item.visibility === "public");
  const paperHref = `/papers/new?ids=${items.map((item) => item.id).join(",")}`;

  async function handlePermanentDelete() {
    if (
      await confirm({
        title: DELETE_CONFIRM_TITLE,
        message: buildDeleteConfirmMessage(items),
        confirmLabel: "永久删除",
        tone: "danger",
      })
    ) {
      onDelete();
    }
  }

  return (
    <Sheet
      open={open && items.length > 0}
      onClose={onClose}
      width={420}
      minWidth={360}
      maxWidth={640}
      ariaLabel="已选题目"
      className="question-basket"
      header={
        <header className="ui-sheet-head">
          <div>
            <h2>选题篮</h2>
            <small>共 {items.length} 道，使用箭头调整组卷顺序</small>
          </div>
          <button type="button" className="ui-icon-btn" aria-label="收起选题篮" onClick={onClose}>
            <X size={16} />
          </button>
        </header>
      }
      footer={
        <>
          <button type="button" className="btn btn-ghost btn-sm basket-clear" onClick={onClear}>
            取消选择
          </button>
          {canDelete ? (
            <button type="button" className="btn btn-ghost btn-sm permanent-delete" onClick={() => void handlePermanentDelete()}>
              <Trash2 size={12} /> 永久删除
            </button>
          ) : null}
          <span className="grow" />
          <Link to={paperHref} className="btn btn-primary">
            <FilePlus2 size={14} /> 去组卷
          </Link>
        </>
      }
    >
      <AnimatedList staggerKey="basket" hasData as="ol" className="basket-list">
        {items.map((question, index) => (
          <AnimatedItem key={question.id} as="li" index={index}>
            <b className="q-no">{index + 1}</b>
            <BasketItemText question={question} />
            <div className="basket-item-actions">
              <button
                type="button"
                className="ui-icon-btn"
                aria-label={`上移第 ${index + 1} 题`}
                disabled={index === 0}
                onClick={() => onMove(index, -1)}
              >
                <ArrowUp size={13} />
              </button>
              <button
                type="button"
                className="ui-icon-btn"
                aria-label={`下移第 ${index + 1} 题`}
                disabled={index === items.length - 1}
                onClick={() => onMove(index, 1)}
              >
                <ArrowDown size={13} />
              </button>
              <button
                type="button"
                className="ui-icon-btn danger"
                aria-label={`移除第 ${index + 1} 题`}
                onClick={() => onRemove(question.id)}
              >
                <Trash2 size={13} />
              </button>
            </div>
          </AnimatedItem>
        ))}
      </AnimatedList>
    </Sheet>
  );
}
