/**
 * 重置密码流程（教师 / 学生共用）：确认 → 调用 → 一次性新密码。
 *
 * **一次性密码**：结果只放在这个组件的局部 state 里（不进 query 缓存 / 存储 / URL）；
 * 显示期间 `useOneTimeSecretGuard` 屏蔽 Esc / 遮罩 / 右上角关闭，只能点「我已保存，关闭」；
 * 关闭、目标切换与卸载都清空，并调用 `onCleared`（页面把 mutation `reset()`，密码不留在 mutation 缓存里）。
 */
import { useEffect, useState } from "react";

import type { PasswordReset } from "@jianti/api-client";
import { ConfirmDialog, Dialog, OneTimeSecretPanel, useOneTimeSecretGuard } from "@jianti/ui";

import { describeResetPasswordError } from "./schoolErrors";

export interface ResetTarget {
  id: string;
  name: string;
  kind: "teacher" | "student";
}

export interface ResetPasswordFlowProps {
  /** null = 流程关闭。 */
  target: ResetTarget | null;
  /** 关闭整个流程（取消、失败后取消、确认已保存）。 */
  onClose: () => void;
  /** 页面注入（`useSchoolMemberResetPassword().mutateAsync` 等）。 */
  run: (id: string) => Promise<PasswordReset>;
  /** 结果被清掉时调用（页面做 mutation.reset()）。 */
  onCleared?: () => void;
  /** 服务端拒绝后，页面需要刷新数据时用（如学生已无账号）。 */
  onFailed?: (err: unknown) => void;
}

export function ResetPasswordFlow({ target, onClose, run, onCleared, onFailed }: ResetPasswordFlowProps) {
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [secret, setSecret] = useState<string | null>(null);

  // 换目标 / 关闭 / 卸载：一律清空（初始密码不留在内存里）。
  const targetId = target?.id ?? null;
  useEffect(() => {
    setPending(false);
    setError(null);
    setSecret(null);
    return () => setSecret(null);
  }, [targetId]);

  function close() {
    setSecret(null);
    setError(null);
    onCleared?.();
 * 运营重置密码流程（POST /platform/users/{id}/reset-password）：先确认（原密码立即失效、新密码只显示一次），
 * 成功后在对话框里用 `OneTimeSecretPanel` 显示新的初始密码。
 * 密码只存在本组件的 state 里：mutation `gcTime: 0`，关闭 / 卸载时清空 state 并 `reset()`；
 * 显示期间 `useOneTimeSecretGuard` 屏蔽 Esc / 遮罩 / 右上角关闭，只能点「我已保存，关闭」。
import { useEffect, useRef, useState } from "react";
import { usePlatformResetPassword } from "@jianti/api-client";
import { describeResetPasswordError } from "./passwordErrors";
export interface ResetPasswordTarget {
  displayName: string;
  target: ResetPasswordTarget | null;
  /** 确认框取消、或密码已保存后关闭时调用；调用方把 target 置空。 */
export function ResetPasswordFlow({ target, onClose }: ResetPasswordFlowProps) {
  const mutation = usePlatformResetPassword();
  const resetRef = useRef(mutation.reset);
  resetRef.current = mutation.reset;
  // 换目标 / 目标清空：丢掉旧的密码与错误。卸载时同样清 mutation。
  useEffect(() => () => resetRef.current(), []);
  function finish() {
    mutation.reset();
    onClose();
  }

  async function confirm() {
    if (!target || pending) return;
    setPending(true);
    setError(null);
    try {
      const result = await run(target.id);
      setSecret(result.initialPassword);
    } catch (err) {
      setError(describeResetPasswordError(err));
      onFailed?.(err);
    } finally {
      setPending(false);
    }
  }

  const guard = useOneTimeSecretGuard(secret !== null, close);
  const who = target ? `「${target.name}」` : "";
  const kindLabel = target?.kind === "student" ? "学生" : "教师";
    if (!target) return;
      const result = await mutation.mutateAsync(target.id);
  const guard = useOneTimeSecretGuard(secret !== null, finish);
  const name = target?.displayName ?? "";

  return (
    <>
      <ConfirmDialog
        open={target !== null && secret === null}
        title={`重置${kindLabel}密码`}
        message={`重置后，${who}的旧密码立即失效，系统会生成一个新的初始密码，只显示一次。请通过安全渠道交给对方，并提醒对方登录后修改。`}
        confirmLabel="重置密码"
        pending={pending}
        error={error}
        onCancel={() => {
          if (!pending) close();
        }}
        onConfirm={() => void confirm()}
      />
      <Dialog
        open={target !== null && secret !== null}
        title="密码已重置"
        size="sm"
        className="reset-secret-dialog"
        {...guard}
      >
        {secret !== null ? (
          <>
            <p className="reset-secret-lead">已重置{who}的密码。</p>
            <OneTimeSecretPanel label="新的初始密码" secret={secret} onAcknowledge={close} />
          </>
        title="重置密码"
        message={`重置「${name}」的密码后，原密码立即失效；新的初始密码只显示一次，请当场复制并通过安全渠道交给本人。`}
        pending={mutation.isPending}
        onCancel={finish}
      <Dialog open={target !== null && secret !== null} title={`已重置「${name}」的密码`} size="md" className="reset-password-dialog" {...guard}>
          <OneTimeSecretPanel label="新的初始密码" secret={secret} onAcknowledge={finish} />
        ) : null}
      </Dialog>
    </>
  );
}
