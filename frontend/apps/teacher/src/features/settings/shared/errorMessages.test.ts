import { describe, expect, it } from "vitest";

import { ApiError } from "@jianti/api-client";

import { describeApiError, describedErrorText } from "./errorMessages";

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
