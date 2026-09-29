/**
 * 作业首页 `/`（docs/rebuild/13 Task 17、学生端设计稿「作业首页」画板）。
 *
 * 组件树：
 *   AssignmentsPage
 *   ├─ 页头：日期 + 问候 + 摘要（待完成 / 批改中 / 已出分，来自 useMyAssignments）
 *   ├─ hero：DueCard（最近要交：截止最早的未交作业，右侧天青进度环「已答 x / N」）+ 右侧小卡
 *   │        （错题本 / 今天练一练，只用真实数据，拿不到就不显示）
 *   └─ 全部作业：SegmentedControl 筛选 + AnimatedList（首次数据错峰）的 AssignmentRow（未交的行带进度条）
 *
 * 进度来自 `MyAssignmentOut.questionCount / answeredCount`（已答 = 选项非空 / 文字非空白 / 有照片，与交卷判定
 * 同一口径）。设计稿里的学科色块、「本周学习」打卡、「用时」没有数据来源，不做。
 */
import {
  getSession,
  useMyAssignments,
  useMyMistakes,
  usePracticeOptions,
  type MyAssignment,
} from "@jianti/api-client";
import { AnimatedItem, AnimatedList, EmptyState, LoopMark, SegmentedControl, SkeletonRows } from "@jianti/ui";
import { ArrowRight, BookMarked, Clock, Target } from "lucide-react";
import { useMemo, useState } from "react";
import { Link } from "react-router";

import { ScoreRing as ProgressRing } from "../results/ScoreRing";
import { JoinByCode } from "./JoinByCode";
import "./assignments.css";
import {
  ANSWER_MODE_LABEL,
  countByFilter,
  formatDayTime,
  formatRemaining,
  formatScore,
  formatToday,
  greeting,
  isDueSoon,
  isTodo,
  isWritable,
  matchesFilter,
  nearestDue,
  sortAssignments,
  STATUS_LABEL,
  type AssignmentFilter,
} from "./assignmentView";

const FILTER_LABEL: Record<AssignmentFilter, string> = { all: "全部", todo: "待完成", grading: "批改中", done: "已出分" };

function answerPath(a: MyAssignment): string {
  return `/assignments/${encodeURIComponent(a.submissionId)}`;
}

function retryPath(a: MyAssignment): string {
  return `${answerPath(a)}/retries`;
}

function resultPath(a: MyAssignment): string {
  return `${answerPath(a)}/result`;
}

function ScoreRing({ score, max }: { score: number; max: number }) {
  const ratio = max > 0 ? Math.min(1, Math.max(0, score / max)) : 0;
  return (
    <span className="st-ring sa-score-ring" aria-hidden="true">
      <svg viewBox="0 0 44 44">
        <circle className="track" cx="22" cy="22" r="18" strokeWidth="4" />
        <circle
          className="val right"
          cx="22"
          cy="22"
          r="18"
          strokeWidth="4"
          pathLength={1}
          strokeDasharray="1"
          strokeDashoffset={String(1 - ratio)}
        />
      </svg>
    </span>
  );
}

function answeredRate(a: MyAssignment): number {
  return a.questionCount > 0 ? Math.min(1, a.answeredCount / a.questionCount) : 0;
}

/** 列表行的作答进度（未交的作业才有）：「已答 x / N」+ 天青进度条。 */
function RowProgress({ assignment }: { assignment: MyAssignment }) {
  if (!isTodo(assignment) || assignment.questionCount <= 0) return null;
  return (
    <span className="sa-prog" data-row-progress>
      <span className="sa-prog-track" aria-hidden="true">
        <i style={{ transform: `scaleX(${answeredRate(assignment)})` }} />
      </span>
      <span>已答 {assignment.answeredCount} / {assignment.questionCount}</span>
    </span>
  );
}

function DueCard({ assignment, now }: { assignment: MyAssignment; now: Date }) {
  const soon = isDueSoon(assignment, now);
  const remaining = assignment.dueAt ? formatRemaining(Date.parse(assignment.dueAt) - now.getTime()) : null;
  const started = assignment.status === "in_progress";
  const progress = `已答 ${assignment.answeredCount} / ${assignment.questionCount}`;
  return (
    <section className="card sa-due" aria-label="最近要交的作业" data-due-card>
      <div className="sa-due-main">
        <small className="sa-due-eyebrow">最近要交</small>
        <b className="sa-due-title">{assignment.title}</b>
        <p className="sa-due-meta">
          <span>满分 {formatScore(assignment.maxScore)}</span>
          <span>{ANSWER_MODE_LABEL[assignment.answerMode]}</span>
          <span>{STATUS_LABEL[assignment.status]}</span>
        </p>
        <div className={soon ? "sa-clock soon" : "sa-clock"} data-due-soon={soon ? "true" : "false"}>
          <Clock size={16} aria-hidden="true" />
          <span>
            {assignment.dueAt ? `${formatDayTime(assignment.dueAt, now)} 截止` : "没有截止时间"}
            {remaining ? ` · ${remaining}` : null}
          </span>
        </div>
        <div className="sa-due-actions">
          <Link className="btn btn-act btn-lg" to={answerPath(assignment)}>
            {started ? "继续作答" : "开始作答"}
            <ArrowRight size={16} aria-hidden="true" />
          </Link>
        </div>
      </div>
      {assignment.questionCount > 0 ? (
        <div className="sa-due-ring" data-due-progress>
          <ProgressRing rate={answeredRate(assignment)} size={116} stroke={9} tone="sky" label={progress}>
            <b>{assignment.answeredCount}</b>
            <span>/ {assignment.questionCount} 题</span>
          </ProgressRing>
          <small>{progress}</small>
        </div>
      ) : null}
    </section>
  );
}

function SideCards() {
  const mistakes = useMyMistakes(false);
  const options = usePracticeOptions();
  const mistakeCount = mistakes.isSuccess ? mistakes.data.length : null;
  const tags = options.isSuccess ? options.data.tags.slice(0, 3) : [];
  if (mistakeCount === null && tags.length === 0) return null;
  return (
    <div className="sa-side">
      {mistakeCount !== null ? (
        <section className="card sa-mini" aria-label="错题本">
          <div className="sa-mini-head">
            <b><BookMarked size={18} aria-hidden="true" />错题本</b>
            <Link className="sa-link" to="/mistakes">去复习</Link>
          </div>
          {mistakeCount > 0 ? (
            <div className="sa-big"><strong>{mistakeCount}</strong><span>道待巩固</span></div>
          ) : (
            <p className="sa-mini-note">现在没有要巩固的错题。</p>
          )}
        </section>
      ) : null}
      {tags.length > 0 ? (
        <section className="card sa-mini" aria-label="今天练一练">
          <div className="sa-mini-head">
            <b><Target size={18} aria-hidden="true" />今天练一练</b>
          </div>
          <div className="sa-chips">
            {tags.map((tag) => (
              <span key={tag.name} className="sa-chip">{tag.name}</span>
            ))}
          </div>
          <Link className="btn sa-mini-btn" to="/practice">去自主练习</Link>
        </section>
      ) : null}
    </div>
  );
}

function RowStatus({ assignment, now }: { assignment: MyAssignment; now: Date }) {
  if (assignment.status === "published") {
    if (assignment.totalScore === null) return <span className="sa-state">{STATUS_LABEL.published}</span>;
    return (
      <span className="sa-score">
        <ScoreRing score={assignment.totalScore} max={assignment.maxScore} />
        <b>
          {formatScore(assignment.totalScore)}
          <small> / {formatScore(assignment.maxScore)}</small>
        </b>
      </span>
    );
  }
  if (assignment.status === "grading") {
    return (
      <span className="sa-grading">
        <LoopMark size={20} animated tone="current" />
        老师正在批改，出分后会在这里看到
      </span>
    );
  }
  if (assignment.closed) return <span className="sa-state"><span className="sa-flag">已关闭</span>老师已经关闭了这份作业</span>;
  if (assignment.pastDue) return <span className="sa-state"><span className="sa-flag">已截止</span>过了截止时间，只能查看</span>;
  const soon = isDueSoon(assignment, now);
  return (
    <span className={soon ? "sa-state soon" : "sa-state"} data-due-soon={soon ? "true" : "false"}>
      <Clock size={14} aria-hidden="true" />
      {assignment.dueAt ? `${formatDayTime(assignment.dueAt, now)} 截止` : "没有截止时间"}
    </span>
  );
}

/** 已交卷、老师开着重练：进重练记录页（解锁与否在那里说明）。 */
function RetryLink({ assignment }: { assignment: MyAssignment }) {
  if (!assignment.retryEnabled || (assignment.status !== "grading" && assignment.status !== "published")) return null;
  return (
    <Link className="btn btn-ghost" to={retryPath(assignment)} data-retry-link>
      重练
    </Link>
  );
}

function RowAction({ assignment }: { assignment: MyAssignment }) {
  if (assignment.status === "published") {
    return (
      <>
        <RetryLink assignment={assignment} />
        <Link className="btn btn-ghost" to={resultPath(assignment)}>查看结果</Link>
      </>
    );
  }
  if (assignment.status === "grading") return <RetryLink assignment={assignment} />;
  if (!isWritable(assignment)) return <Link className="btn btn-ghost" to={answerPath(assignment)}>查看</Link>;
  return assignment.status === "in_progress" ? (
    <Link className="btn btn-act" to={answerPath(assignment)}>继续作答</Link>
  ) : (
    <Link className="btn" to={answerPath(assignment)}>开始作答</Link>
  );
}

function rowMeta(a: MyAssignment, now: Date): string {
  const parts = [`满分 ${formatScore(a.maxScore)}`, ANSWER_MODE_LABEL[a.answerMode]];
  if (a.submittedAt) parts.push(`${formatDayTime(a.submittedAt, now)} 交卷`);
  return parts.join(" · ");
}

export function AssignmentsPage() {
  const query = useMyAssignments();
  const [filter, setFilter] = useState<AssignmentFilter>("all");
  const now = new Date();
  const list = useMemo(() => sortAssignments(query.data ?? []), [query.data]);
  const counts = countByFilter(list);
  const visible = list.filter((a) => matchesFilter(a, filter));
  const due = nearestDue(list);
  const writableCount = list.filter(isWritable).length;
  const name = getSession()?.user.displayName;

  return (
    <div className="sa-page" data-page="assignments">
      <header className="sa-head">
        <p className="sa-eyebrow">{formatToday(now)}</p>
        <h1>{name ? `${greeting(now)}，${name}` : greeting(now)}</h1>
        {query.isSuccess ? (
          <p className="sa-sum" data-summary>
            <span className="sa-pip act"><b>{writableCount}</b> 份作业待完成</span>
            <span className="sa-pip"><b>{counts.grading}</b> 份老师正在批改</span>
            <span className="sa-pip right"><b>{counts.done}</b> 份已出分</span>
          </p>
        ) : null}
      </header>

      {query.isPending ? <SkeletonRows rows={4} variant="doc" label="正在加载作业" /> : null}
      {query.isError ? (
        <div className="sa-error" role="alert">
          作业列表没加载出来。
          <button type="button" className="btn btn-sm" onClick={() => void query.refetch()}>再试一次</button>
        </div>
      ) : null}

      {query.isSuccess ? (
        <>
          <JoinByCode />
          {due || list.length > 0 ? (
            <div className={due ? "sa-hero" : "sa-hero no-due"}>
              {due ? <DueCard assignment={due} now={now} /> : null}
              <SideCards />
            </div>
          ) : null}

          <section className="sa-section" aria-label="全部作业">
            <div className="sa-section-head">
              <h2>全部作业{filter === "all" ? null : <small>{FILTER_LABEL[filter]}</small>}</h2>
              <SegmentedControl
                id="st-assignment-filter"
                ariaLabel="按状态筛选作业"
                value={filter}
                onChange={setFilter}
                options={(Object.keys(FILTER_LABEL) as AssignmentFilter[]).map((value) => ({
                  value,
                  label: FILTER_LABEL[value],
                  count: counts[value],
                  data: { "data-filter": value },
                }))}
              />
            </div>
            {list.length === 0 ? (
              <EmptyState title="还没有作业" description="老师布置作业后会出现在这里；有作业码的话，在上面输入就能领。" />
            ) : visible.length === 0 ? (
              <EmptyState title={`没有${FILTER_LABEL[filter]}的作业`} />
            ) : (
              <AnimatedList className="card sa-rows" staggerKey="assignments" hasData={visible.length > 0}>
                {visible.map((a, index) => (
                  <AnimatedItem
                    key={a.submissionId}
                    index={index}
                    className="sa-row"
                    data-submission-id={a.submissionId}
                    data-status={a.status}
                    data-readonly={isWritable(a) || a.status === "grading" || a.status === "published" ? "false" : "true"}
                  >
                    <div className="sa-row-title">
                      <b>{a.title}</b>
                      <small>{rowMeta(a, now)}</small>
                    </div>
                    <span className="sa-status-label" data-status-label>{STATUS_LABEL[a.status]}</span>
                    <div className="sa-row-state">
                      <RowStatus assignment={a} now={now} />
                      <RowProgress assignment={a} />
                    </div>
                    <div className="sa-row-go"><RowAction assignment={a} /></div>
                  </AnimatedItem>
                ))}
              </AnimatedList>
            )}
          </section>
        </>
      ) : null}
    </div>
  );
}
