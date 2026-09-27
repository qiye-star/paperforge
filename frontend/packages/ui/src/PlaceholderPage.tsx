/**
 * 还没有落地的页面的统一占位（docs/rebuild/09b 第四节）：页标题 + 一张空状态卡片。
 * 各页面在 11~14 阶段落地后替换掉，视觉规格见设计画布「卷匠」页。
 */
export function PlaceholderPage({ title, note }: { title: string; note?: string }) {
  return (
    <div className="page-shell placeholder-page">
      <div className="page-header">
        <h1>{title}</h1>
      </div>
      <section className="card placeholder-card">
        <strong>本页在后续阶段上线</strong>
        <p>{note ?? "功能开发中，届时会出现在这里。"}</p>
      </section>
    </div>
  );
}
