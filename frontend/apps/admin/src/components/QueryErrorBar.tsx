import { ApiError } from "@jianti/api-client";

import "./adminCommon.css";

export interface QueryErrorBarProps {
  error: unknown;
  /** 读取的对象，如「审计日志」；拼成「XX读取失败…」。 */
  what: string;
  onRetry: () => void;
  /** 传了就原样显示这句话（页面已有自己的错误文案时用），仍按 `error.code` 判断要不要给重试。 */
  message?: string;
}

/** 读取失败的提示条（所有管理页共用）：无权限不提供重试；其余给重试按钮。只按 `error.code` 分支。 */
export function QueryErrorBar({ error, what, onRetry, message }: QueryErrorBarProps) {
  const code = error instanceof ApiError ? error.code : null;
  if (code === "forbidden" || code === "not_found") {
    return (
      <div className="form-error admin-query-error" role="alert">
        <span>当前账号没有查看{what}的权限。</span>
      </div>
    );
  }
  return (
    <div className="form-error admin-query-error" role="alert">
      <span>
        {message ?? `${what}读取失败${error instanceof ApiError ? `：${error.detail}` : "，请检查网络后重试。"}`}
      </span>
      <button type="button" className="btn btn-small" onClick={onRetry}>
        重试
      </button>
    </div>
  );
}
