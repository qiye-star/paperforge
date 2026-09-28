// PageHeader.tsx —— 09c §4.15：40px 模块色图标块 + 20px 标题 + 13px 摘要行（状态点用 .pip.attention / .run / .done）。
import type { ReactNode } from "react";

export interface PageHeaderProps {
  title: string;
  icon: ReactNode;
  summary?: ReactNode;
  actions?: ReactNode;
  className?: string;
}

export function PageHeader({ title, icon, summary, actions, className }: PageHeaderProps) {
  return (
    <header className={["ui-page-header", className].filter(Boolean).join(" ")}>
      <div className="ui-page-title">
        <span className="ui-page-tile" aria-hidden="true">{icon}</span>
        <div>
          <h1>{title}</h1>
          {summary ? <div className="ui-page-summary">{summary}</div> : null}
        </div>
      </div>
      {actions ? <div className="ui-page-actions">{actions}</div> : null}
    </header>
  );
}
