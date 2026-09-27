import { describe, expect, it } from "vitest";

import { ApiError } from "@jianti/api-client";

import { describeApiError, describedErrorText, discoveryWarningMessage } from "./errorMessages";

function apiError(code: string, detail = "服务端说明", status = 422): ApiError {
  return new ApiError(code, status, detail, {});
}

describe("describeApiError", () => {
  it("重名挂到显示名称字段", () => {
    expect(describeApiError(apiError("duplicate_name", "x", 409))).toMatchObject({
      code: "duplicate_name",
      field: "displayName",
      message: "已有同名的模型配置，换一个名称",
      detail: null,
    });
  });

  it("三种 Base URL 错误都挂到 Base URL 字段", () => {
    for (const code of ["model_base_url_invalid", "model_base_url_insecure", "model_base_url_private_network"]) {
      expect(describeApiError(apiError(code)).field, code).toBe("baseUrl");
    }
    expect(describeApiError(apiError("model_base_url_private_network")).message).toBe("不能使用内网地址作为 Base URL");
  });

  it("额度用尽给出明确的求助对象", () => {
    expect(describeApiError(apiError("quota_exceeded", "x", 429)).message).toBe(
      "本校平台模型额度已用尽，请联系学校管理员或平台运营",
    );
  });

  it("只看 code，不看 detail 文案", () => {
    const a = describeApiError(apiError("forbidden", "已有同名的模型配置"));
    expect(a.field).toBeNull();
    expect(a.message).toBe("你没有权限执行这个操作");
  });

  it("validation_failed 附上服务端说明", () => {
    const described = describeApiError(apiError("validation_failed", "当前角色不能创建该 scope 的模型配置"));
    expect(describedErrorText(described)).toBe("填写的内容没有通过校验：当前角色不能创建该 scope 的模型配置");
  });

  it("未知错误码兜底为「操作失败（code）」并展示 detail", () => {
    const described = describeApiError(apiError("something_new", "新的说明", 500));
    expect(described.message).toBe("操作失败（something_new）");
    expect(describedErrorText(described)).toBe("操作失败（something_new）：新的说明");
  });

  it("不是 ApiError（网络中断等）时给通用提示", () => {
    expect(describeApiError(new TypeError("Failed to fetch"))).toMatchObject({
      code: null,
      field: null,
      message: "请求没有完成，请检查网络后重试",
    });
  });
});

describe("discoveryWarningMessage", () => {
  it("每个 warningCode 都有专门的中文说明", () => {
    const codes = [
      "list_auth_failed",
      "list_not_supported",
      "list_rate_limited",
      "list_provider_error",
      "list_rejected",
      "list_network_error",
      "list_timeout",
      "list_invalid_response",
      "list_too_large",
      "list_redirected",
      "list_empty",
      "list_not_supported_by_preset",
    ];
    const generic = discoveryWarningMessage(null);
    const messages = new Set<string>();
    for (const code of codes) {
      const message = discoveryWarningMessage(code);
      expect(message, code).not.toBe(generic);
      messages.add(message);
    }
    expect(messages.size).toBe(codes.length);
  });

  it("关键文案", () => {
    expect(discoveryWarningMessage("list_auth_failed")).toBe("服务商拒绝了这个 API Key，请检查是否填对、是否已开通");
    expect(discoveryWarningMessage("list_not_supported_by_preset")).toBe("该服务商不提供模型列表接口");
  });

  it("未知码与 null 给通用说明", () => {
    expect(discoveryWarningMessage("list_brand_new")).toBe("没能从服务商拉到模型列表");
    expect(discoveryWarningMessage(null)).toBe("没能从服务商拉到模型列表");
  });
});
