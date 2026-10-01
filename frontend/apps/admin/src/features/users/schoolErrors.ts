/** 校管教师管理的错误文案（只按 `ApiError.code` 分支，不匹配 detail 文案）。 */
import { ApiError } from "@jianti/api-client";

const NETWORK = "网络异常，请稍后重试";

const SCHOOL_MEMBER_ERRORS: Readonly<Record<string, string>> = {
  cannot_disable_self: "不能停用自己的账号，否则会把自己锁在门外",
  last_school_admin: "这是本校最后一位可用的管理员，不能停用；请先邀请另一位管理员",
  invitation_exists: "这个邮箱已有一条待接受的邀请，请等对方接受、撤销后重发，或换一个邮箱",
  invitation_not_pending: "这条邀请已经不是待接受状态（可能已被接受、撤销或过期），列表已刷新",
  invitation_not_found: "邀请不存在，可能已被撤销",
  casdoor_admin_unavailable: "未配置账号服务，请联系平台运营",
  casdoor_admin_failed: "账号服务调用失败，邀请没有发出；请稍后重试或联系平台运营",
  validation_failed: "填写的内容不符合要求，请检查邮箱格式",
  forbidden: "你没有权限执行这个操作",
  not_found: "教师不存在，可能已被移除",
};

export function describeSchoolMemberError(err: unknown): string {
  if (!(err instanceof ApiError)) return NETWORK;
  return SCHOOL_MEMBER_ERRORS[err.code] ?? `操作失败（${err.code}）`;
}

const RESET_PASSWORD_ERRORS: Readonly<Record<string, string>> = {
  cannot_reset_self: "不能重置自己的密码，请点右上角头像里的「修改密码」",
  validation_failed: "新密码不符合要求：6～64 位，不能包含空格",
  user_not_resettable: "这个账号在账号服务里找不到，无法重置密码；请让对方重新接受邀请",
  student_has_no_account: "该学生还没有账号，先开通账号",
  casdoor_admin_unavailable: "未配置账号服务，请联系平台运营",
  casdoor_admin_failed: "账号服务调用失败，密码没有被重置；请稍后重试或联系平台运营",
  not_found: "没有找到这个人，可能已被移除；列表已刷新",
  forbidden: "你没有权限执行这个操作",
};

/** 重置密码的错误文案（只按 `ApiError.code` 分支，不匹配 detail 文案）。 */
export function describeResetPasswordError(err: unknown): string {
  if (!(err instanceof ApiError)) return NETWORK;
  return RESET_PASSWORD_ERRORS[err.code] ?? `重置失败（${err.code}）`;
}
