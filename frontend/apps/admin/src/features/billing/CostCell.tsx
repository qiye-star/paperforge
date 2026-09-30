import { money, exactNumber, UNPRICED_TEXT } from "./format";

export interface CostCellProps {
  costCny: number | null;
  /** 该行里没有单价快照的调用次数。 */
  unpricedRecordCount?: number;
}

/**
 * 费用单元格。`null` 一律渲染「未定价」——不是 0，也不是「-」；
 * 有已定价部分但仍有未定价调用时，金额下面注明「另有 N 次调用未定价」，避免被当成完整费用。
 */
export function CostCell({ costCny, unpricedRecordCount = 0 }: CostCellProps) {
  if (costCny === null) return <span className="billing-unpriced">{UNPRICED_TEXT}</span>;
  return (
    <>
      {money(costCny)}
      {unpricedRecordCount > 0 ? <small className="billing-partial">另有 {exactNumber(unpricedRecordCount)} 次调用未定价</small> : null}
    </>
  );
}
