/**
 * 回跳路径的开放重定向防护。**照搬旧系统 `app/chatgpt-auth.ts` 的
 * `safeRelativeReturnPath`/`isReservedAuthPath`**（docs/rebuild/05 §3.2「回跳安全」、
 * §6「`returnTo` 的校验规则（直接对照旧实现）」）——那份实现写好了但从未被引用，
 * 是现成的蓝本，这里逐层照搬，不要重写成 05 文档里那个只有四行的简化版：
 * 简化版丢了「对着哨兵 origin 重新 parse 并要求 origin 不变」这一层，挡不住
 * `/\evil.com`、内嵌 `@`、反斜杠这类会被浏览器当成协议相对地址解析的变形输入。
 *
 * 四层防护，任何一层没过都回落到 `fallback`（默认 `"/"`），不抛异常：
 * 1. 必须以 `/` 开头——顺带挡掉 `javascript:`、`https://evil.com` 这类绝对地址
 * 2. 拒绝 `//evil.com`（协议相对 URL）
 * 3. 对着哨兵 origin 重新 `new URL()`，要求解析出的 origin 没有变化
 * 4. 拒绝调用方传入的保留路径（自己的回调页，防止登录套娃）
 *
 * 保留 `search` 与 `hash`。
 */

const SENTINEL_ORIGIN = "https://app.local";

export interface SafeReturnToOptions {
  /** 不允许回跳到的路径（通常是 OIDC 回调页自身），默认空。 */
  reservedPaths?: readonly string[];
  /** 全部校验失败时的兜底值，默认 `"/"`。 */
  fallback?: string;
}

export function safeReturnTo(raw: string | null | undefined, options: SafeReturnToOptions = {}): string {
  const fallback = options.fallback ?? "/";
  const reservedPaths = options.reservedPaths ?? [];

  if (!raw) return fallback;
  if (!raw.startsWith("/") || raw.startsWith("//")) return fallback;

  let url: URL;
  try {
    url = new URL(raw, SENTINEL_ORIGIN);
  } catch {
    return fallback;
  }
  if (url.origin !== SENTINEL_ORIGIN) return fallback;
  if (reservedPaths.includes(url.pathname)) return fallback;

  return `${url.pathname}${url.search}${url.hash}`;
}
