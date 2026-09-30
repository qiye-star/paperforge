/** 贡献量页签：每位教师共享到校本库的题数（条形） + 入库题数与共享占比（GET /school/contributions）。 */
import { EmptyState, SkeletonRows } from "@jianti/ui";

import { percentText, type ContributionBar } from "./bankModel";

interface ContributionsPanelProps {
  loading: boolean;
  error: boolean;
  onRetry: () => void;
  bars: readonly ContributionBar[];
}

export function ContributionsPanel({ loading, error, onRetry, bars }: ContributionsPanelProps) {
  if (loading) return <SkeletonRows rows={4} variant="question" label="正在读取贡献量" />;
  if (error) {
    return (
      <div className="form-error" role="alert">
        <span>贡献量读取失败。</span>
        <button type="button" className="btn btn-small" onClick={onRetry}>
          重试
        </button>
      </div>
    );
  }
  if (bars.length === 0) {
    return (
      <EmptyState title="还没有教师成员" description="邀请教师加入学校后，这里会按人显示共享到校本库的题数。" />
    );
  }
  const totalShared = bars.reduce((sum, bar) => sum + bar.shared, 0);
  return (
    <section className="card school-bank-contrib" aria-label="教师贡献量">
      <p className="school-bank-contrib-total">
        全校已共享 <b>{totalShared}</b> 道题；条长按共享量最多的老师为满格。
      </p>
      <ul className="school-bank-bars">
        {bars.map((bar) => (
          <li key={bar.userId} data-contribution={bar.userId}>
            <span className="school-bank-bar-name">{bar.name}</span>
            <span className="school-bank-bar-track" aria-hidden="true">
              <i style={{ width: `${bar.widthPercent}%` }} />
            </span>
            <span className="school-bank-bar-num">
              共享 <b>{bar.shared}</b>
              <small>
                入库 {bar.approved} · 占比 {percentText(bar.shareRate)}
              </small>
            </span>
          </li>
        ))}
      </ul>
    </section>
  );
}
