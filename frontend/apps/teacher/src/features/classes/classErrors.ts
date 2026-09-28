/**
 * 班级页各操作的错误文案（docs/rebuild/13 Task 13）——只按 `ApiError.code` 分支，不匹配 `detail` 文案
 * （frontend/CLAUDE.md 硬规则；风格照 `features/papers/paperErrors.ts`）。
 *
 * 同一个码在不同操作里意思不同（`duplicate_name` 在建班时是「同学年重名」，在加学生时是「已在本班」或 R30 的
 * 「学号属于你不任教的班级里另一名学生」），所以按操作分成几个函数，而不是一张全局表。
 *
 * R30（计划「执行期补充裁定」）：`addClassStudent` 的两种 409 服务端给的是同一个 `duplicate_name`、没有 `extra`
 * 区分，这里只能用一句同时覆盖两种情形的话；`linkStudentAccount` 的「跨班改关联不够格」与「账号不是本校学生」
 * 都是 404，同样合成一句。
 */
import { ApiError } from "@jianti/api-client";

const NETWORK = "网络异常，请稍后重试";

function fallback(err: ApiError): string {
  if (err.code === "validation_failed") return "填写的内容不符合要求，请检查后再试";
  return `操作失败（${err.code}）`;
}

export function describeCreateClassError(err: unknown): string {
  if (!(err instanceof ApiError)) return NETWORK;
  if (err.code === "duplicate_name") return "这一学年已经有同名的班级，换个名称或学年再试";
  return fallback(err);
}

export function describeUpdateClassError(err: unknown): string {
  if (!(err instanceof ApiError)) return NETWORK;
  if (err.code === "duplicate_name") return "这一学年已经有同名的班级";
  if (err.code === "not_found") return "班级不存在，或你已不再任教这个班";
  return fallback(err);
}

export function describeAddStudentError(err: unknown): string {
  if (!(err instanceof ApiError)) return NETWORK;
  // 两种 409（已在本班 / R30 学号属于不任教班级且姓名不同）服务端同为 duplicate_name、无 extra 区分，
  // 暂合一句；待后端 extra.reason 拆分（14）。
  if (err.code === "duplicate_name") {
    return "没有加入：这个学号的学生已经在本班，或者学号属于你不任教的班级里另一名学生（姓名不一致）。请核对学号和姓名";
  }
  if (err.code === "not_found") return "班级不存在，或你已不再任教这个班";
  return fallback(err);
}

export function describeLinkAccountError(err: unknown): string {
  if (!(err instanceof ApiError)) return NETWORK;
  if (err.code === "student_account_linked") return "这个账号已经关联了另一名学生，请换一个账号";
  if (err.code === "not_found") {
    return "无法更改这名学生的账号：他还在你不任教的班级里，或者这个账号已不是本校的学生账号";
  }
  return fallback(err);
}

export function describeRemoveStudentError(err: unknown): string {
  if (!(err instanceof ApiError)) return NETWORK;
  if (err.code === "not_found") return "这名学生已经不在本班，或你已不再任教这个班";
  return fallback(err);
}

export function describeLoadError(err: unknown): string {
  if (!(err instanceof ApiError)) return NETWORK;
  if (err.code === "not_found") return "班级不存在，或你已不再任教这个班";
  return fallback(err);
}
