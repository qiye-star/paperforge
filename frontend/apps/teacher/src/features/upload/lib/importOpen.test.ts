import { describe, expect, it } from "vitest";

import { resolveImportOpen } from "./importOpen";

describe("resolveImportOpen（规格 6.4）", () => {
  it("没有任何文档也没有本机任务时默认展开，不管记忆", () => {
    expect(resolveImportOpen({ stored: "closed", hasAnything: false, loading: false })).toBe(true);
  });
  it("有内容时按记忆；没记过默认展开", () => {
    expect(resolveImportOpen({ stored: "closed", hasAnything: true, loading: false })).toBe(false);
    expect(resolveImportOpen({ stored: "open", hasAnything: true, loading: false })).toBe(true);
    expect(resolveImportOpen({ stored: null, hasAnything: true, loading: false })).toBe(true);
  });
  it("列表还在读取时先按记忆（避免加载完再跳一下）", () => {
    expect(resolveImportOpen({ stored: "closed", hasAnything: false, loading: true })).toBe(false);
  });
});
