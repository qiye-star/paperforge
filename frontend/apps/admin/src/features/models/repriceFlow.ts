/**
 * 「重算历史用量」两步流程的纯状态机（docs/plan/14 Wave B · B3）：
 *
 *   form（选日期范围）→ 演练（apply=false，只算不写）→ preview（展示行数与新旧合计）→
 *   确认应用（apply=true，**第二次显式点击**）→ done
 *
 * 硬规则：
 * - 只有「本范围已演练成功、没被服务端中止、有命中行」时才允许应用；改了日期范围，演练结果立即作废，
 *   必须重新演练——应用的永远是刚刚看过的那个范围。
 * - 服务端因命中行数超过上限而中止时（`abortedReason`），不给「确认应用」，只给琥珀提示。
 */
import type { RepriceRequest, RepriceResult } from "@jianti/api-client";

export type RepriceStep = "form" | "previewing" | "preview" | "applying" | "done";

export interface RepriceState {
  step: RepriceStep;
  from: string;
  to: string;
  /** 最近一次服务端返回（演练或应用）。 */
  result: RepriceResult | null;
  /** 请求失败时的一句话（已按错误码翻译）。 */
  error: string | null;
}

export type RepriceAction =
  | { type: "setFrom"; value: string }
  | { type: "setTo"; value: string }
  | { type: "previewStarted" }
  | { type: "previewSucceeded"; result: RepriceResult }
  | { type: "applyStarted" }
  | { type: "applySucceeded"; result: RepriceResult }
  | { type: "failed"; message: string }
  | { type: "reset" };

export const INITIAL_REPRICE_STATE: RepriceState = { step: "form", from: "", to: "", result: null, error: null };

export function repriceReducer(state: RepriceState, action: RepriceAction): RepriceState {
  switch (action.type) {
    case "setFrom":
    case "setTo": {
      if (state.step === "previewing" || state.step === "applying") return state;
      const key = action.type === "setFrom" ? "from" : "to";
      // 改范围 = 之前的演练作废；done 之后再改范围等于开始新一轮。
      return { ...state, [key]: action.value, step: "form", result: null, error: null };
    }
    case "previewStarted":
      return { ...state, step: "previewing", result: null, error: null };
    case "previewSucceeded":
      return { ...state, step: "preview", result: action.result, error: null };
    case "applyStarted":
      // 只有停在演练结果上才能进入应用。
      return state.step === "preview" && canApply(state) ? { ...state, step: "applying", error: null } : state;
    case "applySucceeded":
      return { ...state, step: "done", result: action.result, error: null };
    case "failed":
      // 失败回到能重试的那一步：演练失败回 form，应用失败回 preview（演练结果仍然有效）。
      return { ...state, step: state.step === "applying" ? "preview" : "form", error: action.message };
    case "reset":
      return INITIAL_REPRICE_STATE;
  }
}

/** 日期范围是否合法（两端都可留空 = 不限；都填时起不能晚于止）。 */
export function rangeError(state: Pick<RepriceState, "from" | "to">): string | null {
  if (state.from && state.to && state.from > state.to) return "开始日期不能晚于结束日期";
  return null;
}

export function canPreview(state: RepriceState): boolean {
  return (state.step === "form" || state.step === "preview" || state.step === "done") && rangeError(state) === null;
}

/** 演练成功、未被中止、且确有命中行，才允许应用。 */
export function canApply(state: RepriceState): boolean {
  const { result } = state;
  return (
    state.step === "preview" &&
    result !== null &&
    !result.abortedReason &&
    !result.applied &&
    result.rowCount > 0
  );
}

/** 请求体：日期留空就不带（= 不限）；`apply` 由调用方按步骤给。 */
export function buildRepriceRequest(state: Pick<RepriceState, "from" | "to">, apply: boolean): RepriceRequest {
  const body: RepriceRequest = { apply };
  if (state.from) body.from = state.from;
  if (state.to) body.to = state.to;
  return body;
}

/** 新旧合计（人民币，两位小数）；服务端不给合计（中止时）就是 `—`。 */
export function cnyText(value: number | null | undefined): string {
  return value === null || value === undefined ? "—" : `¥${value.toFixed(2)}`;
}
