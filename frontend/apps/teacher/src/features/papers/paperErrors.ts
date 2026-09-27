/**
 * 组卷 / 卷库 / 模板操作的错误文案——只按 `ApiError.code`（以及 `validation_failed` 的 `extra.reason`）分支，
 * 不匹配 `detail` 文案（frontend/CLAUDE.md 硬规则；风格照 `features/bank/bankErrors.ts`）。
 *
 * 唯一透传 `detail` 的是「其余 validation_failed」：服务端按具体字段写了人话，那是"展示"不是"分支"。
 */
import { ApiError } from "@jianti/api-client";

const FIXED_MESSAGES: Readonly<Record<string, string>> = {
  paper_assigned: "这份试卷已布置为作业，不能删除",
  paper_question_unavailable: "有题目已不在题库中，不能加入试卷。请移除标了『已不在题库』的题",
  folder_not_empty: "请先移走文件夹中的试卷和子文件夹，再删除此文件夹",
  folder_depth_exceeded: "卷库文件夹最多支持 8 层",
  duplicate_name: "已有同名的文件夹或模板",
  not_found: "试卷不存在或已被删除",
};

export function describePaperError(err: unknown): string {
  if (!(err instanceof ApiError)) return "网络异常，请稍后重试";

  const fixed = FIXED_MESSAGES[err.code];
  if (fixed) return fixed;

  if (err.code === "validation_failed") {
    if (err.extra.reason === "material_not_contiguous") return "同一则阅读材料的小题需要排在一起";
    return err.detail || "输入不合法";
  }

  return `操作失败（${err.code}）`;
}
