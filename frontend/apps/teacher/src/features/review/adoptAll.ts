/**
 * 批量采纳的统一入口 —— `DiffPanel`（题内差异面板）与 `ReviewStatusBar`（顶部批量按钮）共用。
 *
 * 两个按钮是**同一条 `ADOPT_ALL`** 的两个挂点（docs/plan/10 §3.5/§3.8）。二次确认的文案与
 * 派发逻辑只此一份：各写一份迟早会漂移（改了这句文案却漏改那句，两个入口的确认话术就对不上）。
 *
 * 只改 reducer 状态，**不发起任何网络请求**——`ADOPT_ALL` 之后一次可能牵动几百道题，逐题
 * 串行 PATCH 会打爆请求数；批量落库（`POST /questions/batch-update`）是保存编排（T18）的职责。
 */

import type { Dispatch } from "react";

import type { ReviewAction } from "./reviewMachine";

/** 批量采纳前二次确认；教师确认后派发一条 `ADOPT_ALL`。 */
export function confirmAdoptAll(dispatch: Dispatch<ReviewAction>, source: "text" | "vision"): void {
  const label = source === "text" ? "文字层" : "视觉";
  if (!window.confirm(`将本卷所有未处理的差异字段统一采纳「${label}」的取值？`)) return;
  dispatch({ type: "ADOPT_ALL", source });
}
