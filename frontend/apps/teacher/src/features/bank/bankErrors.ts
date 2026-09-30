/**
 * 题库操作的错误文案——只按 `ApiError.code` 分支，不匹配 `detail` 文案
 * （frontend/CLAUDE.md 硬规则；风格照 `features/settings/shared/errorMessages.ts`）。
 *
 * 少数几个码的文案由服务端按具体情形生成，这里只透传 `detail`——那是"展示"不是"分支"：分支判断
 * 仍然只看 `code`。目前一共四个：`variation_rejected`（规则层校验原因）、`idempotency_conflict`
 * （幂等冲突原因）、`variation_source_ineligible` 的图片类原因（未在下面四个固定原因之列时，见
 * `variationSourceIneligibleMessage`），以及 `source_changed`——服务端按上下文写了三句不同的话
 * （生成时检查点②失败、采用时哈希不一致、原题已被删除），这里不区分是哪一句，有 `detail` 就用它，
 * 没有（理论上不会发生）才退回下面的固定文案兜底。
 */
import { ApiError } from "@jianti/api-client";

const FIXED_MESSAGES: Readonly<Record<string, string>> = {
  question_referenced: "有题目已被组卷或作业引用，不能删除",
  folder_not_empty: "请先移走文件夹中的题目和子文件夹，再删除此文件夹（其中可能有其他学科/学段或尚未入库的题目）",
  folder_depth_exceeded: "题库文件夹最多支持 8 层",
  duplicate_name: "同一位置已有同名文件夹",
  question_not_in_bank: "所选题目里有还没入库的题（仍在审核中），入库后才能共享到校本库",
  quota_exceeded: "本月变式额度已用完，请联系管理员",
  model_timeout: "模型响应超时，可在模型配置里调大超时后重试",
  // 僵尸扫描写进运行的 errorCode（轮询到 failed 时才会见到，不是 HTTP 错误码）。
  variation_run_interrupted: "生成进程意外中断，请重新发起",
};

/** `source_changed` 没有 detail 时的兜底（服务端理应总是给 detail，这里只是防御）。 */
const SOURCE_CHANGED_FALLBACK = "原题在生成后发生了变化，请放弃本批并重新生成";

/** 这两个码的文案由服务端按具体情形生成（规则层原因/幂等冲突原因就在 detail 里），直接透传。 */
const DETAIL_PASSTHROUGH_CODES = new Set(["variation_rejected", "idempotency_conflict"]);

/** `variation_source_ineligible` 的 `extra.reason`——四类有固定文案，其余（含图片三类）透传 detail。 */
function variationSourceIneligibleMessage(error: ApiError): string {
  const reason = error.extra.reason;
  switch (reason) {
    case "not_approved":
      return "原题不存在或尚未入库";
    case "needs_review":
      return "请先完成人工核对，再基于这道题生成变式";
    case "is_variation":
      return "为避免知识点逐代漂移，暂不支持继续改写变式题";
    case "answer_missing":
      return "本题暂无答案，无法生成变式。可先通过答案补录补齐";
    default:
      // 图片三类等未在上面枚举的原因：服务端已经按具体情形给了人话文案，直接用。
      return error.detail;
  }
}

export function describeBankError(error: unknown): string {
  if (!(error instanceof ApiError)) return "网络请求失败，请重试";

  const fixed = FIXED_MESSAGES[error.code];
  if (fixed) return fixed;

  if (error.code === "source_changed") return error.detail || SOURCE_CHANGED_FALLBACK;

  if (error.code === "variation_source_ineligible") return variationSourceIneligibleMessage(error);

  if (DETAIL_PASSTHROUGH_CODES.has(error.code)) return error.detail;

  return error.detail ? `操作失败（${error.code}）：${error.detail}` : `操作失败（${error.code}）`;
}

/**
 * 共享到校本库 / 取消共享（`POST /questions/visibility`）的错误文案。`not_found`（404）在这个端点上只会是「有题目不存在，或
 * 不是你自己创建的」——服务端整批校验、一道都没动；别的端点上的 404 语义不同，所以不放进全局 `describeBankError`。
 */
export function describeVisibilityError(error: unknown): string {
  if (error instanceof ApiError && error.code === "not_found") {
    return "所选题目里有已不存在的题，或不是你创建的题（只能共享 / 取消共享自己的题），这一批都没有改动，请刷新后重试";
  }
  return describeBankError(error);
}
