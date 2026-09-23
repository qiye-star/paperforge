import { describe, expect, it } from "vitest";

import { deriveCodeChallenge, generateCodeVerifier, generateState } from "./pkce";

/** RFC 7636 §4.1：code_verifier 只能出现这个字符集，长度 43~128。 */
const VERIFIER_CHARSET = /^[A-Za-z0-9\-._~]+$/;
/** base64url，无 padding。 */
const BASE64URL_NO_PADDING = /^[A-Za-z0-9\-_]+$/;

describe("generateCodeVerifier", () => {
  it("长度落在 RFC 7636 要求的 43~128 区间", () => {
    const verifier = generateCodeVerifier();
    expect(verifier.length).toBeGreaterThanOrEqual(43);
    expect(verifier.length).toBeLessThanOrEqual(128);
  });

  it("字符集满足 RFC 7636 §4.1（unreserved 字符）", () => {
    expect(generateCodeVerifier()).toMatch(VERIFIER_CHARSET);
  });

  it("每次调用都不同（不是写死的常量）", () => {
    const seen = new Set(Array.from({ length: 20 }, () => generateCodeVerifier()));
    expect(seen.size).toBe(20);
  });
});

describe("deriveCodeChallenge", () => {
  it("是 verifier 的 SHA-256 摘要，base64url 编码、无 padding", async () => {
    const verifier = generateCodeVerifier();
    const challenge = await deriveCodeChallenge(verifier);
    expect(challenge).toMatch(BASE64URL_NO_PADDING);
    // SHA-256 摘要固定 32 字节，base64url 编码后（无 padding）恒为 43 字符。
    expect(challenge.length).toBe(43);
  });

  it("同一个 verifier 每次派生出相同的 challenge（纯函数，不掺随机）", async () => {
    const verifier = generateCodeVerifier();
    const first = await deriveCodeChallenge(verifier);
    const second = await deriveCodeChallenge(verifier);
    expect(first).toBe(second);
  });

  it("对已知输入产出已知的 RFC 7636 附录 B 示例值", async () => {
    // RFC 7636 附录 B 给的官方示例向量，用来确认 SHA-256 + base64url 的实现没有细节错误
    // （比如漏做 base64 → base64url 的字符替换，或者忘了去掉 padding）。
    const verifier = "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk";
    const challenge = await deriveCodeChallenge(verifier);
    expect(challenge).toBe("E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM");
  });

  it("不同 verifier 派生出不同 challenge", async () => {
    const a = await deriveCodeChallenge(generateCodeVerifier());
    const b = await deriveCodeChallenge(generateCodeVerifier());
    expect(a).not.toBe(b);
  });
});

describe("generateState", () => {
  it("是 base64url 字符串，非空", () => {
    const state = generateState();
    expect(state.length).toBeGreaterThan(0);
    expect(state).toMatch(BASE64URL_NO_PADDING);
  });

  it("每次调用都不同", () => {
    const seen = new Set(Array.from({ length: 20 }, () => generateState()));
    expect(seen.size).toBe(20);
  });

  it("与 code_verifier 相互独立（不是同一份随机数的两种编码）", () => {
    const state = generateState();
    const verifier = generateCodeVerifier();
    expect(state).not.toBe(verifier);
  });
});
