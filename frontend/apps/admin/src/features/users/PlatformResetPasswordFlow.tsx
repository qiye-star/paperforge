/**
 * 运营重置密码流程（POST /platform/users/{id}/reset-password）：先确认（原密码立即失效、新密码只显示一次），
 * 成功后在对话框里用 `OneTimeSecretPanel` 显示新的初始密码。
 *
 * 密码只存在本组件的 state 里：mutation `gcTime: 0`，关闭 / 卸载时清空 state 并 `reset()`；
 * 显示期间 `useOneTimeSecretGuard` 屏蔽 Esc / 遮罩 / 右上角关闭，只能点「我已保存，关闭」。
 */
import { useEffect, useRef, useState } from "react";

import { usePlatformResetPassword } from "@jianti/api-client";
import { ConfirmDialog, Dialog, OneTimeSecretPanel, useOneTimeSecretGuard } from "@jianti/ui";

import { describeResetPasswordError } from "./passwordErrors";

export interface ResetPasswordTarget {
  id: string;
  displayName: string;
}

export interface PlatformResetPasswordFlowProps {
  target: ResetPasswordTarget | null;
  /** 确认框取消、或密码已保存后关闭时调用；调用方把 target 置空。 */
  onClose: () => void;
}

export function PlatformResetPasswordFlow({ target, onClose }: PlatformResetPasswordFlowProps) {
  const mutation = usePlatformResetPassword();
  const [secret, setSecret] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const resetRef = useRef(mutation.reset);
  resetRef.current = mutation.reset;

  // 换目标 / 目标清空：丢掉旧的密码与错误。卸载时同样清 mutation。
  const targetId = target?.id ?? null;
  useEffect(() => {
    setSecret(null);
    setError(null);
  }, [targetId]);
  useEffect(() => () => resetRef.current(), []);

  function finish() {
    setSecret(null);
    setError(null);
    mutation.reset();
    onClose();
  }

  async function confirm() {
    if (!target) return;
    setError(null);
    try {
      const result = await mutation.mutateAsync(target.id);
      setSecret(result.initialPassword);
    } catch (err) {
      setError(describeResetPasswordError(err));
    }
  }

  const guard = useOneTimeSecretGuard(secret !== null, finish);
  const name = target?.displayName ?? "";

  return (
    <>
      <ConfirmDialog
        open={target !== null && secret === null}
        title="重置密码"
        message={`重置「${name}」的密码后，原密码立即失效；新的初始密码只显示一次，请当场复制并通过安全渠道交给本人。`}
        confirmLabel="重置密码"
        pending={mutation.isPending}
        error={error}
        onCancel={finish}
        onConfirm={() => void confirm()}
      />
      <Dialog open={target !== null && secret !== null} title={`已重置「${name}」的密码`} size="md" className="reset-password-dialog" {...guard}>
        {secret !== null ? (
          <OneTimeSecretPanel label="新的初始密码" secret={secret} onAcknowledge={finish} />
        ) : null}
      </Dialog>
    </>
  );
}
