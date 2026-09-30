import { ApiError } from "@jianti/api-client";

/** 账单/配额读取失败的提示条：无权限不提供重试；其余给重试按钮。只按 `error.code` 分支。 */
export function QueryErrorBar({ error, what, onRetry }: { error: unknown; what: string; onRetry: () => void }) {
  const code = error instanceof ApiError ? error.code : null;
  if (code === "forbidden" || code === "not_found") {
    return (
      <div className="form-error billing-error" role="alert">
        <span>当前账号没有查看{what}的权限。</span>
      </div>
    );
  }
  return (
    <div className="form-error billing-error" role="alert">
      <span>
        {what}读取失败{error instanceof ApiError ? `：${error.detail}` : "，请检查网络后重试。"}
      </span>
      <button type="button" className="btn btn-sm" onClick={onRetry}>
        重试
      </button>
    </div>
  );
}
