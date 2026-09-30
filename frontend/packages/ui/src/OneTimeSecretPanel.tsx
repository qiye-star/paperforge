/**
 * 14-F0：一次性密码面板。密码只活在 props 里：不写 storage、不进 query 缓存。
 * 配合 Dialog 使用：`<Dialog {...useOneTimeSecretGuard(secretShown, close)} …>` 屏蔽 Esc / 点遮罩 / 右上角关闭，
 * 只能点「我已保存，关闭」。
 */
import { Copy } from "lucide-react";
import { useEffect, useRef, useState } from "react";

export interface OneTimeSecretPanelProps {
  label: string;
  secret: string;
  loginUrl?: string;
  onAcknowledge: () => void;
  className?: string;
}

type CopyState = "idle" | "copied" | "selected";

export function OneTimeSecretPanel({ label, secret, loginUrl, onAcknowledge, className }: OneTimeSecretPanelProps) {
  const valueRef = useRef<HTMLElement>(null);
  const [state, setState] = useState<CopyState>("idle");

  function selectText() {
    const node = valueRef.current;
    const selection = window.getSelection?.();
    if (!node || !selection) return;
    const range = document.createRange();
    range.selectNodeContents(node);
    selection.removeAllRanges();
    selection.addRange(range);
  }

  async function copy() {
    try {
      await navigator.clipboard.writeText(secret);
      setState("copied");
    } catch {
      // 无剪贴板权限（非 https、被策略禁用）：选中文字，让用户自己 Ctrl+C。
      selectText();
      setState("selected");
    }
  }

  return (
    <div className={["ui-secret", className].filter(Boolean).join(" ")}>
      <p className="ui-secret-label">{label}</p>
      <div className="ui-secret-row">
        <code ref={valueRef} className="ui-secret-value" data-secret-value>{secret}</code>
        <button type="button" className="btn" data-secret-copy onClick={() => void copy()}>
          <Copy size={14} aria-hidden="true" />
          复制
        </button>
      </div>
      <p className="ui-secret-copy-state" role="status" data-secret-copy-state>
        {state === "copied" ? "已复制" : state === "selected" ? "已选中，请按 Ctrl+C 复制" : ""}
      </p>
      {loginUrl ? (
        <p className="ui-secret-login">
          登录地址：<a href={loginUrl} target="_blank" rel="noreferrer">{loginUrl}</a>
        </p>
      ) : null}
      <p className="ui-secret-note" data-secret-note>仅显示一次，关闭后无法再次查看</p>
      <div className="ui-secret-actions">
        <button type="button" className="btn btn-primary" data-secret-ack onClick={onAcknowledge}>我已保存，关闭</button>
      </div>
    </div>
  );
}

/**
 * 密码显示期间的关闭防护：返回可直接铺给 `<Dialog>` 的 props（不可 Esc/遮罩关闭、隐藏右上角 X、onClose 在 active 时为空操作，否则透传第二个参数），
 * 并在页面被刷新/关闭时触发浏览器的离开确认。active 为 false 时返回默认行为。
 */
export function useOneTimeSecretGuard(active: boolean, onClose: () => void = noop): { dismissible: boolean; hideClose: boolean; onClose: () => void } {
  useEffect(() => {
    if (!active) return undefined;
    const handler = (event: BeforeUnloadEvent) => {
      event.preventDefault();
    };
    window.addEventListener("beforeunload", handler);
    return () => window.removeEventListener("beforeunload", handler);
  }, [active]);
  return { dismissible: !active, hideClose: active, onClose: active ? noop : onClose };
}

function noop() {
  /* 密码显示期间不允许以其它方式关闭 */
}
