/**
 * 租户管理的错误文案（只按 `ApiError.code` 分支，不匹配 `detail` 文案——frontend/CLAUDE.md 硬规则）。
 * 不同操作里同一个码的说法可能不同，但这里的码在租户域里含义稳定，用一张表即可。
 */
import { ApiError } from "@jianti/api-client";

const NETWORK = "网络异常，请稍后重试";

const TENANT_ERRORS: Readonly<Record<string, string>> = {
  tenant_name_mismatch: "输入的名称与租户名称不一致，请逐字核对后再试",
  tenant_restore_window_passed: "已超过 90 天恢复期，无法恢复；数据随时可能被清理",
  tenant_deleted: "这个租户已被删除，请先恢复再操作",
  tenant_not_deleted: "这个租户并未被删除，无需恢复",
  casdoor_admin_unavailable: "账号服务未配置管理凭据，暂时无法创建初始管理员账号；请先在部署环境配置后再试",
  casdoor_admin_failed: "账号服务调用失败，租户没有创建；请稍后重试或检查账号服务",
  invitation_exists: "这个邮箱已有一条待接受的邀请，请等对方接受或换一个邮箱",
  duplicate_name: "已经有同名的租户，换个名称再试",
  validation_failed: "填写的内容不符合要求，请检查名称和邮箱格式",
  not_found: "租户不存在，可能已被清理",
};

export function describeTenantError(err: unknown): string {
  if (!(err instanceof ApiError)) return NETWORK;
  return TENANT_ERRORS[err.code] ?? `操作失败（${err.code}）`;
}
