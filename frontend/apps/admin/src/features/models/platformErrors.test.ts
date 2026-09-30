import { describe, expect, it } from "vitest";

import { ApiError } from "@jianti/api-client";

import { describeApiError, describedErrorText } from "./platformErrors";

const apiError = (code: string, detail = "服务端说明", status = 422) => new ApiError(code, status, detail, {});

describe("describeApiError", () => {
  it("重名挂到显示名称字段", () => {
    expect(describeApiError(apiError("duplicate_name", "x", 409))).toMatchObject({
      code: "duplicate_name",
      field: "displayName",
      detail: null,
    });
  });

  it("三种 Base URL 错误都挂到 Base URL 字段", () => {
    for (const code of ["model_base_url_invalid", "model_base_url_insecure", "model_base_url_private_network"]) {
      expect(describeApiError(apiError(code)).field, code).toBe("baseUrl");
    }
  });

  it("只看 code，不看 detail 文案", () => {
    const described = describeApiError(apiError("forbidden", "重名了 duplicate_name"));
    expect(described.field).toBeNull();
    expect(described.message).toBe("你没有权限执行这个操作");
  });

  it("validation_failed 附上服务端说明；未知码兜底并展示 detail", () => {
    expect(describedErrorText(describeApiError(apiError("validation_failed", "未知的服务商模板")))).toBe(
      "填写的内容没有通过校验：未知的服务商模板",
    );
    expect(describedErrorText(describeApiError(apiError("something_new", "新的说明", 500)))).toBe(
      "操作失败（something_new）：新的说明",
    );
  });

  it("不是 ApiError（网络中断等）时给通用提示", () => {
    expect(describeApiError(new TypeError("Failed to fetch"))).toMatchObject({
      code: null,
      field: null,
      message: "请求没有完成，请检查网络后重试",
    });
  });
});
