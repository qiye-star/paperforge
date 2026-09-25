/**
 * "骨架阶段"占位页——三个 app 的每个导航项本阶段都还没有真实页面（10~14 阶段各自落地），
 * 先给一个统一、可点击、样式一致的占位，而不是让侧栏链接指向不存在的空白页。
 */
export function PlaceholderPage({ title, note }: { title: string; note?: string }) {
  return (
    <div className="page-shell">
      <h1>{title}</h1>
      <p className="muted">{note ?? "骨架阶段（docs/rebuild/09）。业务页面见对应阶段文档。"}</p>
    </div>
  );
}
