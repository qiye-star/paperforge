/** 重置密码的错误文案（只按 `ApiError.code` 分支，不匹配 `detail`）。 */
import { ApiError } from "@jianti/api-client";

const NETWORK = "网络异常，密码没有重置，请稍后重试";

const RESET_ERRORS: Readonly<Record<string, string>> = {
  cannot_reset_self: "不能重置自己的密码；请点右上角头像里的「修改密码」",
  validation_failed: "新密码不符合要求：6～64 位，不能包含空格",
  user_not_resettable: "这个账号在账号服务里找不到，无法重置密码",
  casdoor_admin_unavailable: "账号服务未配置管理凭据，暂时无法重置密码；请先在部署环境配置后再试",
  casdoor_admin_failed: "账号服务调用失败，密码没有改变；请稍后重试",
  not_found: "用户不存在，可能已被清理",
};

export function describeResetPasswordError(err: unknown): string {
  if (!(err instanceof ApiError)) return NETWORK;
  return RESET_ERRORS[err.code] ?? `重置失败（${err.code}）`;
}
