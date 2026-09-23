/**
 * `/auth/*` 端点的请求/响应形状。
 *
 * **手写、临时**——docs/rebuild/06 起 `make contract` 会从 OpenAPI 生成
 * `generated/schema.d.ts`，届时这里的类型改成从那边 re-export，不再手写。
 * 05 阶段后端还没有 OpenAPI 导出管线，先手写这一份，字段名与
 * `jianti_api/routers/auth.py` 的 `CamelModel` 逐一对应（camelCase，见
 * backend/CLAUDE.md「出入参：camelCase」）。
 */

/** 与后端 `jianti_adapters.auth.apps.AppKey` 的四个取值一一对应。 */
export type AppKeyValue = "teacher" | "student" | "admin" | "admin-ops";

export interface AuthConfigApp {
  app: AppKeyValue;
  clientId: string;
  organization: string;
  authorizeEndpoint: string;
  callbackPath: string;
  scope: string;
}

export interface AuthConfigResponse {
  apps: AuthConfigApp[];
}

export interface MembershipOut {
  tenantId: string;
  tenantName: string;
  role: string;
}

export interface UserOut {
  id: string;
  displayName: string;
  email: string | null;
  pool: string;
}

export interface ExchangeResponse {
  accessToken: string;
  expiresIn: number;
  user: UserOut;
  tenants: MembershipOut[];
}

export interface RefreshResponse {
  accessToken: string;
  expiresIn: number;
}

export interface MeResponse {
  user: UserOut;
  tenants: MembershipOut[];
}
