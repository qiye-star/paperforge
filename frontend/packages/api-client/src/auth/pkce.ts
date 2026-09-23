/**
 * PKCE（RFC 7636）：`code_verifier` / `code_challenge` 生成，纯 Web Crypto，无第三方依赖。
 *
 * docs/rebuild/05 §3.2：授权码 + PKCE，因为 SPA 没有安全的地方放 client_secret；
 * `code_verifier` 自始至终只存在浏览器内存/sessionStorage，永远不发给任何服务器，
 * 只有它的 SHA-256 摘要（`code_challenge`）会出现在跳转 URL 里。
 */

/** 43~128 字符，取中间值；base64url 编码后天然落在这个区间。 */
const VERIFIER_BYTES = 64;
const STATE_BYTES = 24;

export function generateCodeVerifier(): string {
  return base64UrlEncode(randomBytes(VERIFIER_BYTES));
}

export async function deriveCodeChallenge(verifier: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
  return base64UrlEncode(new Uint8Array(digest));
}

/** OIDC `state`：防 CSRF，与 code_verifier 无关，独立生成。 */
export function generateState(): string {
  return base64UrlEncode(randomBytes(STATE_BYTES));
}

function randomBytes(length: number): Uint8Array {
  const bytes = new Uint8Array(length);
  crypto.getRandomValues(bytes);
  return bytes;
}

function base64UrlEncode(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  // base64 → base64url：62/63 号字符换掉，去掉补位 "="（RFC 7636 §4.1 硬性要求无 padding）。
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
