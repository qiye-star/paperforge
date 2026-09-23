/**
 * docs/rebuild/05 验收清单第 8 条：`//evil.com`、`https://evil.com`、`javascript:` 全部被拒。
 * 逐层对照 `app/chatgpt-auth.ts` 的 `safeRelativeReturnPath` 行为——那份实现是这里的蓝本，
 * 这些用例基本就是把它没有自动化测试覆盖过的行为补上。
 */

import { describe, expect, it } from "vitest";

import { safeReturnTo } from "./returnTo";

describe("safeReturnTo：拒绝开放重定向", () => {
  it("拒绝协议相对 URL //evil.com", () => {
    expect(safeReturnTo("//evil.com")).toBe("/");
    expect(safeReturnTo("//evil.com/path")).toBe("/");
  });

  it("拒绝绝对 URL https://evil.com", () => {
    expect(safeReturnTo("https://evil.com")).toBe("/");
    expect(safeReturnTo("http://evil.com/steal")).toBe("/");
  });

  it("拒绝 javascript: 伪协议", () => {
    expect(safeReturnTo("javascript:alert(1)")).toBe("/");
  });

  it("拒绝反斜杠变形地址（会被部分环境当协议相对解析）", () => {
    expect(safeReturnTo("/\\evil.com")).toBe("/");
    expect(safeReturnTo("/\\/evil.com")).toBe("/");
  });

  it("以 / 开头但内嵌 @ 时不会被误判成外部地址", () => {
    // new URL("/@evil.com", "https://app.local") 的 origin 仍是 app.local，
    // path 就是字面量 "/@evil.com"——这是一条合法的站内路径，不是重定向，应当放行。
    // 真正危险的是能改变 origin 的输入（协议相对、绝对 URL），前两条用例已经覆盖。
    expect(safeReturnTo("/@evil.com")).toBe("/@evil.com");
  });

  it("拒绝不以 / 开头的相对路径", () => {
    expect(safeReturnTo("evil.com")).toBe("/");
    expect(safeReturnTo("")).toBe("/");
  });

  it("null / undefined 回落默认值", () => {
    expect(safeReturnTo(null)).toBe("/");
    expect(safeReturnTo(undefined)).toBe("/");
  });

  it("支持自定义 fallback", () => {
    expect(safeReturnTo("//evil.com", { fallback: "/dashboard" })).toBe("/dashboard");
  });
});

describe("safeReturnTo：保留路径", () => {
  it("拒绝回跳到调用方声明的保留路径（防止登录套娃）", () => {
    expect(safeReturnTo("/auth/callback", { reservedPaths: ["/auth/callback"] })).toBe("/");
    expect(safeReturnTo("/auth/callback?code=x", { reservedPaths: ["/auth/callback"] })).toBe("/");
  });

  it("不同路径不受影响", () => {
    expect(safeReturnTo("/bank", { reservedPaths: ["/auth/callback"] })).toBe("/bank");
  });
});

describe("safeReturnTo：合法输入原样放行", () => {
  it("普通相对路径", () => {
    expect(safeReturnTo("/bank")).toBe("/bank");
  });

  it("保留 query 与 hash", () => {
    expect(safeReturnTo("/review/abc?tab=questions#top")).toBe("/review/abc?tab=questions#top");
  });

  it("根路径", () => {
    expect(safeReturnTo("/")).toBe("/");
  });
});
