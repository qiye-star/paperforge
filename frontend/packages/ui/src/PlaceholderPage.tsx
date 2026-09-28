// PlaceholderPage.tsx —— 还没有落地的页面（12~14 阶段替换）：PageHeader + EmptyState。
import { LayoutGrid } from "lucide-react";
import type { ReactNode } from "react";

import { EmptyState } from "./EmptyState";
import { PageHeader } from "./PageHeader";

export function PlaceholderPage({ title, note, icon }: { title: string; note?: string; icon?: ReactNode }) {
  return (
    <div className="page-shell placeholder-page">
      <PageHeader title={title} icon={icon ?? <LayoutGrid size={20} strokeWidth={1.75} />} />
      <section className="card placeholder-card">
        <EmptyState title="本页在后续阶段上线" description={note ?? "功能开发中，届时会出现在这里。"} />
      </section>
    </div>
  );
}
