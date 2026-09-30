/**
 * `/reports` 作业报表（docs/plan/14 Wave C · C4，docs/rebuild/14 §3.4；仅学校管理员）。
 * 日期范围（作业创建时间，北京日期，含首尾两天）+ 四个页签：总览 / 班级 / 知识点掌握 / 教师使用。
 * 各页签只挂载当前这一个，各自取数；范围变了才重新请求。权限由服务端逐端点校验。
 */
import { useMemo, useState } from "react";
import { ChartColumn } from "lucide-react";

import { PageHeader, SegmentedControl } from "@jianti/ui";

import { ClassesPanel } from "./ClassesPanel";
import { MasteryPanel } from "./MasteryPanel";
import { OverviewPanel } from "./OverviewPanel";
import { EMPTY_RANGE, lastDaysRange, rangeProblem, rangeQuery, type DateRange } from "./reportsModel";
import { TeachersPanel } from "./TeachersPanel";
import "./reports.css";

type Tab = "overview" | "classes" | "mastery" | "teachers";

const TABS = [
  { value: "overview" as const, label: "总览" },
  { value: "classes" as const, label: "班级" },
  { value: "mastery" as const, label: "知识点掌握" },
  { value: "teachers" as const, label: "教师使用" },
];

function sameRange(a: DateRange, b: DateRange): boolean {
  return a.from === b.from && a.to === b.to;
}

export default function ReportsPage() {
  const [tab, setTab] = useState<Tab>("overview");
  const [range, setRange] = useState<DateRange>(EMPTY_RANGE);
  const problem = rangeProblem(range);
  // 起止颠倒时不发请求：沿用上一次合法范围，等用户改对。
  const [applied, setApplied] = useState<DateRange>(EMPTY_RANGE);
  const effective = problem ? applied : range;
  if (!problem && !sameRange(applied, range)) setApplied(range);
  const query = useMemo(() => rangeQuery(effective), [effective]);
  const rangeKey = `${effective.from}|${effective.to}`;

  const presets: { label: string; value: DateRange }[] = [
    { label: "近 7 天", value: lastDaysRange(7) },
    { label: "近 30 天", value: lastDaysRange(30) },
    { label: "全部时间", value: EMPTY_RANGE },
  ];

  return (
    <div className="page-shell reports-page">
      <PageHeader
        title="作业报表"
        icon={<ChartColumn />}
        summary={<span>全校作业的完成情况、得分分布、知识点掌握与教师使用情况；范围按作业的布置日期计。</span>}
      />

      <div className="reports-toolbar">
        <SegmentedControl id="reports-tab" ariaLabel="报表视图" value={tab} onChange={setTab} options={TABS} />
        <div className="reports-range" role="group" aria-label="日期范围">
          <label>
            <span>从</span>
            <input
              type="date"
              aria-label="开始日期"
              value={range.from}
              onChange={(event) => setRange((current) => ({ ...current, from: event.target.value }))}
            />
          </label>
          <label>
            <span>到</span>
            <input
              type="date"
              aria-label="结束日期"
              value={range.to}
              onChange={(event) => setRange((current) => ({ ...current, to: event.target.value }))}
            />
          </label>
          {presets.map((preset) => (
            <button
              key={preset.label}
              type="button"
              className={sameRange(range, preset.value) ? "btn btn-small is-active" : "btn btn-small"}
              aria-pressed={sameRange(range, preset.value)}
              onClick={() => setRange(preset.value)}
            >
              {preset.label}
            </button>
          ))}
        </div>
      </div>
      {problem ? (
        <p className="form-error" role="alert">
          {problem}，请调整后再查看。
        </p>
      ) : null}

      {tab === "overview" ? <OverviewPanel key={rangeKey} range={query} /> : null}
      {tab === "classes" ? <ClassesPanel range={query} /> : null}
      {tab === "mastery" ? <MasteryPanel key={rangeKey} range={query} /> : null}
      {tab === "teachers" ? <TeachersPanel range={query} /> : null}
    </div>
  );
}
