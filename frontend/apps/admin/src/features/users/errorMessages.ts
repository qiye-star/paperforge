/** 用户管理的错误文案（只按 `ApiError.code` 分支）。 */
import { ApiError } from "@jianti/api-client";

const NETWORK = "网络异常，请稍后重试";

const USER_ERRORS: Readonly<Record<string, string>> = {
  cannot_disable_self: "不能停用自己的账号，否则会把自己锁在门外",
  not_found: "用户不存在",
};

export function describeUserError(err: unknown): string {
  if (!(err instanceof ApiError)) return NETWORK;
  return USER_ERRORS[err.code] ?? `操作失败（${err.code}）`;
}
