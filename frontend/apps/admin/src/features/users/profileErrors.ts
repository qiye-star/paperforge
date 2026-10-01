/** 修改用户资料（运营）的错误文案（只按 `ApiError.code` 分支，不匹配 `detail`）。 */
import { ApiError } from "@jianti/api-client";

const NETWORK = "网络异常，没有保存，请稍后重试";

const EDIT_USER_ERRORS: Readonly<Record<string, string>> = {
  email_taken: "这个邮箱已被其他账号使用，请换一个",
  validation_failed: "填写的内容不符合要求：显示名不能为空，邮箱格式要正确且不能用系统占位邮箱",
  user_not_resettable: "这个账号在账号服务里找不到，无法修改",
  casdoor_admin_unavailable: "账号服务未配置管理凭据，暂时无法修改；请先在部署环境配置后再试",
  casdoor_admin_failed: "账号服务调用失败，资料没有改变；请稍后重试",
  not_found: "用户不存在，可能已被清理",
};

export function describeEditUserError(err: unknown): string {
  if (!(err instanceof ApiError)) return NETWORK;
  return EDIT_USER_ERRORS[err.code] ?? `保存失败（${err.code}）`;
}
