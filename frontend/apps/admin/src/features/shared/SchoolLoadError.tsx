/** 列表 / 详情读取失败：空态样式 + 重试按钮（与教师端 / 学生端一致，替代页面顶部的提示条）。 */
import { EmptyState } from "@jianti/ui";

export function SchoolLoadError({ title, onRetry }: { title: string; onRetry: () => void }) {
  return (
    <div role="alert" data-load-error>
      <EmptyState
        title={title}
        description="请检查网络后重试。"
        action={
          <button type="button" className="btn btn-small" onClick={onRetry}>
            重试
          </button>
        }
      />
    </div>
  );
}
