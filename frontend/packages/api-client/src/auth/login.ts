/**
 * 发起登录：取 `/auth/config` → 生成 PKCE verifier/challenge 与 state →
 * 存进 sessionStorage → 整页跳到 Casdoor 的授权页（docs/rebuild/05 §3.1 时序图的前半段）。
 *
 * 不需要显式传 `organization`：四个 Casdoor application 各自固定属于一个 organization
 * （`jianti-teacher`/`jianti-student`/`jianti-admin` → `jianti-biz`，`jianti-admin-ops` →
 * `jianti-ops`，见 deploy/CLAUDE.md 坑#2），选哪个 `app` 就已经决定了登录去哪个池子；
 * 管理后台的"学校管理员登录"/"平台运营登录"两个按钮分别调 `startLogin("admin", ...)`
 * 和 `startLogin("admin-ops", ...)`。
 */

import { fetchAuthConfig } from "./client";
import { deriveCodeChallenge, generateCodeVerifier, generateState } from "./pkce";
import { savePendingAuth } from "./storage";
import type { AppKeyValue } from "./types";

export async function startLogin(app: AppKeyValue, returnTo: string): Promise<void> {
  const config = await fetchAuthConfig();
  const appConfig = config.apps.find((candidate) => candidate.app === app);
  if (!appConfig) {
    // 未配置（开发环境常见：Casdoor 凭据还没填进 deploy/.env）——不重试、不吞掉，
    // 让调用方（多半是 <RequireAuth>）把这个错误展示出来，而不是无限重定向。
    throw new Error(`登录入口「${app}」当前未配置，无法发起登录`);
  }

  const codeVerifier = generateCodeVerifier();
  const codeChallenge = await deriveCodeChallenge(codeVerifier);
  const state = generateState();
  savePendingAuth(app, { codeVerifier, state, returnTo });

  const redirectUri = window.location.origin + appConfig.callbackPath;
  const params = new URLSearchParams({
    client_id: appConfig.clientId,
    response_type: "code",
    redirect_uri: redirectUri,
    scope: appConfig.scope,
    state,
    code_challenge: codeChallenge,
    code_challenge_method: "S256",
  });

  window.location.assign(`${appConfig.authorizeEndpoint}?${params.toString()}`);
}
