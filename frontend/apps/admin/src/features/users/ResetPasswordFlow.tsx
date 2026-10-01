/**
 * 重置密码流程（教师 / 学生共用）：管理员**自己设置新密码**，输入两次校验，提交即生效。
 *
 * 密码只存在 `SetPasswordDialog` 的局部 state 里（不进 query 缓存 / 存储 / URL），也不再有「一次性初始密码」要展示——
 * 新密码是管理员自己定的，服务端不回显。关闭 / 失败后页面把 mutation `reset()`（`onCleared`）。
 */
import type { ResetPasswordVars } from "@jianti/api-client";
import { SetPasswordDialog } from "@jianti/ui";

import { describeResetPasswordError } from "./schoolErrors";

export interface ResetTarget {
  id: string;
  name: string;
  kind: "teacher" | "student";
}

export interface ResetPasswordFlowProps {
  /** null = 流程关闭。 */
  target: ResetTarget | null;
  /** 关闭整个流程（取消、成功后点「完成」）。 */
  onClose: () => void;
  /** 页面注入（`useSchoolMemberResetPassword().mutateAsync` 等）。 */
  run: (vars: ResetPasswordVars) => Promise<unknown>;
  /** 流程结束时调用（页面做 mutation.reset()）。 */
  onCleared?: () => void;
  /** 服务端拒绝后，页面需要刷新数据时用（如学生已无账号）。 */
  onFailed?: (err: unknown) => void;
}

export function ResetPasswordFlow({ target, onClose, run, onCleared, onFailed }: ResetPasswordFlowProps) {
  function close() {
    onCleared?.();
    onClose();
  }

  async function submit(newPassword: string) {
    if (!target) return;
    try {
      await run({ id: target.id, newPassword });
    } catch (err) {
      onFailed?.(err);
      throw new Error(describeResetPasswordError(err));
    }
  }

  return <SetPasswordDialog open={target !== null} onClose={close} targetName={target?.name ?? ""} onSubmit={submit} />;
}
