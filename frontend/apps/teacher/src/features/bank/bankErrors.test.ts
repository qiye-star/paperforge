import { describe, expect, it } from "vitest";

import { ApiError } from "@jianti/api-client";

import { describeBankError, describeVisibilityError } from "./bankErrors";

function apiError(code: string, over: { detail?: string; extra?: Record<string, unknown>; status?: number } = {}): ApiError {
  return new ApiError(code, over.status ?? 422, over.detail ?? "服务端说明", over.extra ?? {});
}

describe("describeBankError", () => {
  it("非 ApiError（网络中断等）给通用提示", () => {
    expect(describeBankError(new TypeError("Failed to fetch"))).toBe("网络请求失败，请重试");
    expect(describeBankError("plain string")).toBe("网络请求失败，请重试");
    expect(describeBankError(undefined)).toBe("网络请求失败，请重试");
  });

  it.each([
    ["question_referenced", "有题目已被组卷或作业引用，不能删除"],
    ["folder_not_empty", "请先移走文件夹中的题目和子文件夹，再删除此文件夹（其中可能有其他学科/学段或尚未入库的题目）"],
    ["folder_depth_exceeded", "题库文件夹最多支持 8 层"],
    ["duplicate_name", "同一位置已有同名文件夹"],
    ["quota_exceeded", "本月变式额度已用完，请联系管理员"],
    ["model_timeout", "模型响应超时，可在模型配置里调大超时后重试"],
    ["variation_run_interrupted", "生成进程意外中断，请重新发起"],
  ])("%s → 固定文案，只看 code 不看 detail", (code, expected) => {
    expect(describeBankError(apiError(code, { detail: "无关的服务端说明，不应该出现" }))).toBe(expected);
  });

  it("source_changed：有 detail 就用服务端按具体情形写的那句（final-review-D M4）", () => {
    expect(describeBankError(apiError("source_changed", { detail: "原题在这批候选生成期间被修改，请放弃本批并重新生成" }))).toBe(
      "原题在这批候选生成期间被修改，请放弃本批并重新生成",
    );
    expect(describeBankError(apiError("source_changed", { detail: "原题已不存在，无法采用本批候选题" }))).toBe(
      "原题已不存在，无法采用本批候选题",
    );
  });

  it("source_changed：没有 detail 时退回固定文案兜底", () => {
    expect(describeBankError(apiError("source_changed", { detail: "" }))).toBe(
      "原题在生成后发生了变化，请放弃本批并重新生成",
    );
  });

  it.each([
    ["not_approved", "原题不存在或尚未入库"],
    ["needs_review", "请先完成人工核对，再基于这道题生成变式"],
    ["is_variation", "为避免知识点逐代漂移，暂不支持继续改写变式题"],
    ["answer_missing", "本题暂无答案，无法生成变式。可先通过答案补录补齐"],
  ])("variation_source_ineligible + extra.reason=%s → 固定文案", (reason, expected) => {
    expect(
      describeBankError(apiError("variation_source_ineligible", { extra: { reason } })),
    ).toBe(expected);
  });

  it("variation_source_ineligible 的图片类原因（未在四类之列）：透传服务端 detail", () => {
    expect(
      describeBankError(
        apiError("variation_source_ineligible", {
          extra: { reason: "image_too_large" },
          detail: "原题的题图超过 8 MB，无法用于生成变式",
        }),
      ),
    ).toBe("原题的题图超过 8 MB，无法用于生成变式");
  });

  it("variation_rejected：透传服务端 detail（规则层原因在里面）", () => {
    expect(describeBankError(apiError("variation_rejected", { detail: "选项键重复：A、A" }))).toBe(
      "选项键重复：A、A",
    );
  });

  it("idempotency_conflict：透传服务端 detail", () => {
    expect(
      describeBankError(apiError("idempotency_conflict", { detail: "同一个 idempotencyKey 已提交过不同的请求" })),
    ).toBe("同一个 idempotencyKey 已提交过不同的请求");
  });

  it("其余 ApiError：兜底为「操作失败（code）」，有 detail 时附加", () => {
    expect(describeBankError(apiError("something_new", { detail: "新的说明" }))).toBe(
      "操作失败（something_new）：新的说明",
    );
  });

  it("其余 ApiError 没有 detail 时不附加冒号", () => {
    expect(describeBankError(apiError("something_new", { detail: "" }))).toBe("操作失败（something_new）");
  });
});

describe("共享 / 取消共享的错误文案（14 D4）", () => {
  it("question_not_in_bank → 固定文案（只看 code）", () => {
    const message = describeBankError(apiError("question_not_in_bank", { detail: "不该出现" }));
    expect(message).toContain("还没入库");
    expect(message).not.toContain("不该出现");
    expect(describeVisibilityError(apiError("question_not_in_bank"))).toBe(message);
  });

  it("not_found（404）在这个端点上映射成「只能动自己的题、整批没改动」", () => {
    const message = describeVisibilityError(apiError("not_found", { status: 404, detail: "Not Found" }));
    expect(message).toContain("不是你创建的题");
    expect(message).toContain("都没有改动");
  });

  it("全局 describeBankError 不吞 not_found（别的端点上 404 语义不同）；其余错误照旧", () => {
    expect(describeBankError(apiError("not_found", { status: 404, detail: "x" }))).toBe("操作失败（not_found）：x");
    expect(describeVisibilityError(new TypeError("Failed to fetch"))).toBe("网络请求失败，请重试");
  });
});
