// components/ImportPanel.tsx —— 09c §6.4：导入面板（Collapse 卡片）。左栏拖放区 + 配对 + 清单，右栏卷面信息 + 模型，底栏说明 + 收起 + 开始上传。
import { Collapse } from "@jianti/ui";
import type { ReactNode } from "react";

export interface ImportPanelProps {
  id: string;
  open: boolean;
  left: ReactNode;
  right: ReactNode;
  fileCount: number;
  running: boolean;
  onCollapse: () => void;
  onStart: () => void;
}

export function ImportPanel({ id, open, left, right, fileCount, running, onCollapse, onStart }: ImportPanelProps) {
  return (
    <Collapse open={open} id={id} className="import-collapse">
      <section className="card import" aria-label="导入试卷">
        <div className="import-inner">
          <div className="import-left">{left}</div>
          <aside className="import-right">{right}</aside>
        </div>
        <footer className="import-foot">
          {/* 原页头说明后半句的原文。 */}
          <small>原卷与页面图先存盘，模型没配好也不会丢。</small>
          <span className="import-foot-actions">
            <button type="button" className="btn btn-ghost" onClick={onCollapse}>
              收起
            </button>
            <button type="button" className="btn btn-primary upload-start" disabled={fileCount === 0 || running} onClick={onStart}>
              {running ? "上传中…" : `开始上传 ${fileCount} 份`}
            </button>
          </span>
        </footer>
      </section>
    </Collapse>
  );
}
