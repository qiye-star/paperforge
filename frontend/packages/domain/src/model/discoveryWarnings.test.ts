import { describe, expect, it } from "vitest";

import { discoveryWarningMessage } from "./discoveryWarnings";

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
    expect(discoveryWarningMessage("toString")).toBe("没能从服务商拉到模型列表");
  });
});
