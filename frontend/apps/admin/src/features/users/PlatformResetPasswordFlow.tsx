/**
 * 运营重置密码流程（POST /platform/users/{id}/reset-password）：运营**自己设置新密码**，输入两次校验。
 *
 * 密码只存在 `SetPasswordDialog` 的局部 state 里：提交后 mutation `gcTime: 0`，关闭 / 卸载时 `reset()`；
 * 新密码是运营自己定的，服务端不回显，也就没有「一次性初始密码」要展示。
 */
import { useEffect, useRef } from "react";

import { usePlatformResetPassword } from "@jianti/api-client";
import { SetPasswordDialog } from "@jianti/ui";

import { describeResetPasswordError } from "./passwordErrors";

export interface ResetPasswordTarget {
  id: string;
  displayName: string;
}

export interface PlatformResetPasswordFlowProps {
  target: ResetPasswordTarget | null;
  /** 取消、或重置完成点「完成」后调用；调用方把 target 置空。 */
  onClose: () => void;
}

export function PlatformResetPasswordFlow({ target, onClose }: PlatformResetPasswordFlowProps) {
  const mutation = usePlatformResetPassword();
  const resetRef = useRef(mutation.reset);
  resetRef.current = mutation.reset;

  // 卸载时同样清 mutation。
  useEffect(() => () => resetRef.current(), []);

  function finish() {
    mutation.reset();
    onClose();
  }

  async function submit(newPassword: string) {
    if (!target) return;
    try {
      await mutation.mutateAsync({ id: target.id, newPassword });
    } catch (err) {
      throw new Error(describeResetPasswordError(err));
    }
  }

  return (
    <SetPasswordDialog open={target !== null} onClose={finish} targetName={target?.displayName ?? ""} onSubmit={submit} />
  );
}
