/**
 * `describePaperError`：只按 `ApiError.code`（和 `validation_failed` 的 `extra.reason`）分支，每个分支一条。
 */
import { ApiError } from "@jianti/api-client";
import { describe, expect, it } from "vitest";

import { describePaperError } from "./paperErrors";

function apiError(code: string, detail = "服务端文案", extra: Record<string, unknown> = {}): ApiError {
  return new ApiError(code, 400, detail, extra);
}

describe("describePaperError", () => {
  it.each([
    ["paper_assigned", "这份试卷已布置为作业，不能删除"],
    ["paper_question_unavailable", "有题目已不在题库中，不能加入试卷。请移除标了『已不在题库』的题"],
    ["folder_not_empty", "请先移走文件夹中的试卷和子文件夹，再删除此文件夹"],
    ["folder_depth_exceeded", "卷库文件夹最多支持 8 层"],
    ["duplicate_name", "已有同名的文件夹或模板"],
    ["not_found", "试卷不存在或已被删除"],
  ])("%s → 固定文案（不看 detail）", (code, message) => {
    expect(describePaperError(apiError(code, "不该出现的文案"))).toBe(message);
  });

  it("validation_failed + material_not_contiguous → 材料相邻文案", () => {
    expect(describePaperError(apiError("validation_failed", "x", { reason: "material_not_contiguous" }))).toBe(
      "同一则阅读材料的小题需要排在一起",
    );
  });

  it("其余 validation_failed → 服务端 detail", () => {
    expect(describePaperError(apiError("validation_failed", "标题不能为空", { reason: "empty" }))).toBe("标题不能为空");
  });

  it("validation_failed 没有 detail → 输入不合法", () => {
    expect(describePaperError(apiError("validation_failed", ""))).toBe("输入不合法");
  });

  it("非 ApiError（网络中断、未知异常）→ 网络异常", () => {
    expect(describePaperError(new TypeError("Failed to fetch"))).toBe("网络异常，请稍后重试");
    expect(describePaperError("boom")).toBe("网络异常，请稍后重试");
    expect(describePaperError(undefined)).toBe("网络异常，请稍后重试");
  });

  it("其它码 → 操作失败（{code}）", () => {
    expect(describePaperError(apiError("forbidden", "无权限"))).toBe("操作失败（forbidden）");
  });
});
