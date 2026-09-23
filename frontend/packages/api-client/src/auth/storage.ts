/**
 * 登录发起 → 回调这段窗口期要跨页面存活的数据（PKCE verifier、state、原始 returnTo）。
 *
 * 用 `sessionStorage` 而不是内存：`startLogin()` 之后浏览器整页跳到 Casdoor，
 * 当前 JS 上下文（包括任何内存变量）会被销毁，回调页是一次全新的页面加载。
 * `sessionStorage` 存活到标签页关闭，且不随请求发送（对比 cookie），符合这里
 * "只有这个标签页的登录流程自己用得到"的需求。
 *
 * `takePendingAuth()` 读取后立即删除——**一次性**，防止回调 URL 被刷新或重放时
 * 用同一个 code 再交换一次（Casdoor 的 code 本身也是一次性的，服务端会拒绝，
 * 但在那之前先自己挡一层，报错信息更明确）。
 */

import type { AppKeyValue } from "./types";

const STORAGE_KEY_PREFIX = "jianti.auth.pending.";

export interface PendingAuth {
  codeVerifier: string;
  state: string;
  returnTo: string;
}

function storageKey(app: AppKeyValue): string {
  return `${STORAGE_KEY_PREFIX}${app}`;
}

export function savePendingAuth(app: AppKeyValue, pending: PendingAuth): void {
  sessionStorage.setItem(storageKey(app), JSON.stringify(pending));
}

export function takePendingAuth(app: AppKeyValue): PendingAuth | null {
  const key = storageKey(app);
  const raw = sessionStorage.getItem(key);
  sessionStorage.removeItem(key);
  if (!raw) return null;
  try {
    return JSON.parse(raw) as PendingAuth;
  } catch {
    return null;
  }
}
