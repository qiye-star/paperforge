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

/**
 * 不消费地"偷看" `candidates` 里哪一个 app 的待处理登录记录匹配这次回调的 `state`
 * （admin 端两个认证池 `admin`/`admin-ops` 共用同一个 `/auth/callback` 路由，回调页
 * 自己不知道这次完成的是哪个池子的登录，得靠存下来的 `state` 反查）。
 *
 * 按 `state` 精确匹配，而不是"哪个候选先存在就选哪个"——否则用户点了一个池子的登录、
 * 中途返回又点了另一个池子，前一个池子未消费的残留记录会被误当成这次回调的来源。
 * 真正的消费/校验仍然发生在 `handleAuthCallback()` 内部的 `takePendingAuth()`，这里
 * 只是帮调用方决定该把哪个 `app` 传给它。
 */
export function peekPendingAuthApp(candidates: readonly AppKeyValue[], state: string): AppKeyValue | null {
  for (const app of candidates) {
    const raw = sessionStorage.getItem(storageKey(app));
    if (!raw) continue;
    try {
      const pending = JSON.parse(raw) as PendingAuth;
      if (pending.state === state) return app;
    } catch {
      continue;
    }
  }
  return null;
}
