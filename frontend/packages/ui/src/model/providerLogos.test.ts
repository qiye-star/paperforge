import { describe, expect, it } from "vitest";

import { PROVIDER_LOGO_KEYS, providerLogoUrl } from "./providerLogos";

describe("providerLogoUrl", () => {
  it("模板用到的每个图标名都解析成一个 svg 资源地址", () => {
    expect(PROVIDER_LOGO_KEYS).toHaveLength(12);
    for (const key of PROVIDER_LOGO_KEYS) {
      const url = providerLogoUrl(key);
      expect(url, key).toEqual(expect.any(String));
      expect(url, key).toMatch(new RegExp(`${key}\\.svg`));
    }
  });

  it("没有图标或未知图标名时返回 null（由调用方画首字母）", () => {
    expect(providerLogoUrl(null)).toBeNull();
    expect(providerLogoUrl(undefined)).toBeNull();
    expect(providerLogoUrl("")).toBeNull();
    expect(providerLogoUrl("not-a-logo")).toBeNull();
    expect(providerLogoUrl("toString")).toBeNull();
  });
});
