/**
 * 校管班级页各操作的错误文案——只按 `ApiError.code`（与 `extra.reason` 这类机器字段）分支，不匹配 `detail` 文案。
 */
import { ApiError } from "@jianti/api-client";

const NETWORK = "网络异常，请稍后重试";

function fallback(err: ApiError): string {
  if (err.code === "validation_failed") return "填写的内容不符合要求，请检查后再试";
  return `操作失败（${err.code}）`;
}

export function describeLoadError(err: unknown): string {
  if (!(err instanceof ApiError)) return NETWORK;
  if (err.code === "not_found") return "班级不存在或已不可见";
  return fallback(err);
}

export function describeClassError(err: unknown): string {
  if (!(err instanceof ApiError)) return NETWORK;
  if (err.code === "duplicate_name") return "这一学年已经有同名的班级，换个名称或学年再试";
  if (err.code === "not_found") return "班级不存在或已不可见";
  return fallback(err);
}

export function describeAddStudentError(err: unknown): string {
  if (!(err instanceof ApiError)) return NETWORK;
  if (err.code === "duplicate_name") {
    if (err.extra.reason === "duplicate_in_class") return "这个学号的学生已经在本班";
    if (err.extra.reason === "name_mismatch") return "这个学号在本校已属于另一名姓名不同的学生，请核对学号和姓名";
    return "没有加入：学号已在本班，或与本校已有学生的姓名不一致";
  }
  if (err.code === "username_taken") return "这个登录用户名已被占用，请换一个";
  if (err.code === "student_already_has_account") return "这名学生已经有登录账号了，不用再开通；要换登录方式请用「重置密码」或「绑定邮箱」";
  if (err.code === "casdoor_admin_unavailable") return "未配置账号服务，没有加入；请联系平台运营，或先不填用户名只加入名册";
  if (err.code === "casdoor_admin_failed") return "账号服务调用失败，学生没有加入；请稍后重试";
  if (err.code === "validation_failed") return "填写的内容不符合要求，请检查学号、姓名和用户名";
  if (err.code === "not_found") return "班级不存在或已不可见";
  return fallback(err);
}

/** 绑定 / 解绑学生邮箱。 */
export function describeStudentEmailError(err: unknown): string {
  if (!(err instanceof ApiError)) return NETWORK;
  switch (err.code) {
    case "email_taken":
      return "这个邮箱已被其他账号使用，请换一个";
    case "validation_failed":
      return "邮箱格式不正确，或使用了系统占位邮箱";
    case "student_has_no_account":
      return "这名学生还没有登录账号，先开通账号再绑定邮箱";
    case "user_not_resettable":
      return "这个账号在账号服务里找不到，无法修改邮箱";
    case "casdoor_admin_unavailable":
      return "未配置账号服务，请联系平台运营";
    case "casdoor_admin_failed":
      return "账号服务调用失败，邮箱没有改变；请稍后重试";
    case "not_found":
      return "这名学生已经不在本校，列表已刷新";
    default:
      return fallback(err);
  }
}

export function describeLinkAccountError(err: unknown): string {
  if (!(err instanceof ApiError)) return NETWORK;
  if (err.code === "student_account_linked") return "这个账号已经关联了另一名学生，请换一个账号";
  if (err.code === "not_found") return "无法更改账号关联：学生或账号已不在本校";
  return fallback(err);
}

export function describeRemoveStudentError(err: unknown): string {
  if (!(err instanceof ApiError)) return NETWORK;
  if (err.code === "not_found") return "这名学生已经不在本班";
  return fallback(err);
}

/** 未配置 Casdoor 管理凭据时，账号模式的固定提示。 */
export const ACCOUNT_UNAVAILABLE_MESSAGE = "未配置账号服务，请联系平台运营";

/** 名册导入（预览 / 真实导入）除 `roster_invalid`（由界面渲染逐行错误表）以外的错误。 */
export function describeRosterError(err: unknown): string {
  if (!(err instanceof ApiError)) return NETWORK;
  switch (err.code) {
    case "casdoor_admin_unavailable":
      return ACCOUNT_UNAVAILABLE_MESSAGE;
    case "payload_too_large":
      return "文件超过 2MB，请拆分后再导入";
    case "not_found":
      return "班级不存在或已不可见";
    case "roster_invalid":
      return "名册文件有错误，请修改后重新选择文件";
    default:
      return fallback(err);
  }
}

/** 任教教师保存失败；`nameOf` 把 `extra.userIds` 里的 id 翻成姓名。 */
export function describeTeachersError(err: unknown, nameOf: (userId: string) => string): string {
  if (!(err instanceof ApiError)) return NETWORK;
  if (err.code === "class_teachers_invalid") {
    const ids = err.extra.userIds ?? err.extra.user_ids;
    if (Array.isArray(ids) && ids.length > 0) {
      return `这些成员已停用或不是本校教师：${ids.map((id) => nameOf(String(id))).join("、")}。请换人后再保存`;
    }
    return "任教名单不合法：同一位教师只能出现一次，且至少要有一位主讲教师";
  }
  if (err.code === "not_found") return "班级不存在或已不可见";
  return fallback(err);
}

export function describeTeacherDraftProblem(
  problem: { code: "incomplete_row" } | { code: "duplicate_teacher"; userId: string } | { code: "no_lead" },
  nameOf: (userId: string) => string,
): string {
  switch (problem.code) {
    case "incomplete_row":
      return "有一行还没有选择教师，请选择或删除这一行";
    case "duplicate_teacher":
      return `${nameOf(problem.userId)} 重复出现了，同一位教师只能选一次`;
    case "no_lead":
      return "至少要有一位主讲教师";
  }
}
