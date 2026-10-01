/**
 * 登录用户修改自己的密码：`POST /account/change-password`，必须带当前密码。
 *
 * 密码只活在这次调用的参数里：mutation `gcTime: 0`，不写缓存、不落存储、不进 URL。
 * 错误文案只按 `ApiError.code` 分支（不匹配 `detail`），见 `describeChangePasswordError`。
 */
import { useMutation } from "@tanstack/react-query";

import { ApiError } from "../errors";
import type { components } from "../generated/schema";
import { apiFetchJson, jsonRequest } from "../http";

export type ChangePasswordInput = components["schemas"]["ChangePasswordIn"];
export type ChangePasswordResult = components["schemas"]["ChangePasswordOut"];

export async function changeOwnPassword(input: ChangePasswordInput): Promise<ChangePasswordResult> {
  return apiFetchJson<ChangePasswordResult>("/account/change-password", jsonRequest(input));
}

export function useChangePassword() {
  return useMutation({ mutationFn: changeOwnPassword, gcTime: 0 });
}

const NETWORK = "网络异常，密码没有修改，请稍后重试";

const CHANGE_PASSWORD_ERRORS: Readonly<Record<string, string>> = {
  current_password_invalid: "当前密码不正确",
  password_unchanged: "新密码不能与当前密码相同",
  validation_failed: "新密码不符合要求：6～64 位，不能包含空格",
  user_not_resettable: "找不到你在账号服务中的账号，无法修改密码，请联系管理员",
  casdoor_admin_unavailable: "账号服务暂未开放自助修改密码，请联系管理员",
  casdoor_admin_failed: "账号服务暂时不可用，密码没有改变，请稍后重试",
  unauthenticated: "登录已过期，请重新登录后再修改密码",
};

export function describeChangePasswordError(err: unknown): string {
  if (!(err instanceof ApiError)) return NETWORK;
  return CHANGE_PASSWORD_ERRORS[err.code] ?? `修改失败（${err.code}）`;
}
