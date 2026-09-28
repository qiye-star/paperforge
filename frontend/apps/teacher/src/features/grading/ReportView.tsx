/**
 * 班级报表页签（docs/plan/13 Task 16；保留旧 `AssignmentWorkspace` 的「分析」）：
 * 班级平均得分率、每生得分率、每题正确率、每知识点正确率、薄弱题列表。
 *
 * - `rate = null`（R33：该题 / 知识点还没有已评提交）显示「暂无数据」，不显示 0%、不上红圈、不进薄弱题。
 * - 红圈（朱红）只给得分率 < 70% 的学生与题（决策 46）。
 * - 每生同分按 `Intl.Collator("zh-CN")` 排姓名（`sortReportStudents`）。
 * - 知识点行「去题库找题」→ `/bank?tag=…`（11 阶段 `bankFilters.ts` 的参数名是 `tag`，不是 `tags`）。
 */
import type { AssignmentReport } from "@jianti/api-client";
import { EmptyState, SkeletonRows } from "@jianti/ui";
import { useMemo } from "react";
import { Link } from "react-router";

import {
  bankLinkForTag,
  formatRate,
  formatScore,
  isWeakRate,
  sortReportStudents,
  type AssignmentItem,
} from "./gradingModel";

export interface ReportViewProps {
  report: AssignmentReport | undefined;
  items: readonly AssignmentItem[];
  error: string | null;
}

function RateCell({ rate }: { rate: number | null }) {
  return (
    <span className={isWeakRate(rate) ? "grading-rate is-weak" : rate === null ? "grading-rate is-empty" : "grading-rate"}>
      {formatRate(rate)}
    </span>
  );
}

function RateBar({ rate }: { rate: number | null }) {
  if (rate === null) return <span className="grading-bar is-empty" aria-hidden="true" />;
  return (
    <span className="grading-bar" aria-hidden="true">
      <i className={isWeakRate(rate) ? "is-weak" : undefined} style={{ width: `${Math.round(Math.min(Math.max(rate, 0), 1) * 100)}%` }} />
    </span>
  );
}

export function ReportView({ report, items, error }: ReportViewProps) {
  const students = useMemo(() => (report ? sortReportStudents(report.students) : []), [report]);
  const numberOf = useMemo(
    () => new Map(items.map((item) => [item.questionId, item.snapshot.number || String(item.position)])),
    [items],
  );

  if (error) return <p className="grading-inline-error" role="alert">{error}</p>;
  if (!report) return <SkeletonRows rows={4} variant="doc" label="正在加载报表" />;

  const weakQuestions = report.questions.filter((question) => report.weakQuestionIds.includes(question.questionId));

  return (
    <div className="grading-report" data-testid="grading-report">
      <section className="card grading-report-summary" aria-label="班级概况">
        <div>
          <span className="muted">班级平均得分率</span>
          <b className={isWeakRate(report.classAverageRate) ? "grading-stat-number is-weak" : "grading-stat-number"}>
            {formatRate(report.classAverageRate)}
          </b>
        </div>
        <div>
          <span className="muted">已评 / 布置</span>
          <b className="grading-stat-number">
            {report.gradedCount} / {report.assignedCount}
          </b>
        </div>
        <div className="grading-report-weak">
          <span className="muted">薄弱题（得分率低于 70%）</span>
          {weakQuestions.length === 0 ? (
            <span>暂无薄弱题</span>
          ) : (
            <ul aria-label="薄弱题">
              {weakQuestions.map((question) => (
                <li key={question.questionId} data-question-id={question.questionId}>
                  <span className="q-no is-attention">{numberOf.get(question.questionId) ?? question.position}</span>
                  <RateCell rate={question.rate} />
                </li>
              ))}
            </ul>
          )}
        </div>
      </section>

      <div className="grading-report-columns">
        <section className="card" aria-label="每生得分率">
          <h2 className="grading-report-title">每生得分率</h2>
          {students.length === 0 ? (
            <EmptyState title="还没有已评的学生" />
          ) : (
            <table className="grading-table">
              <thead>
                <tr>
                  <th scope="col">学生</th>
                  <th scope="col">得分</th>
                  <th scope="col">得分率</th>
                </tr>
              </thead>
              <tbody>
                {students.map((student) => (
                  <tr key={student.studentId} data-student-id={student.studentId} data-weak={isWeakRate(student.rate) ? "true" : "false"}>
                    <td className="grading-student-name">{student.name}</td>
                    <td className="num">
                      {formatScore(student.earned)} / {formatScore(student.maximum)}
                    </td>
                    <td>
                      <RateCell rate={student.rate} />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </section>

        <section className="card" aria-label="每题正确率">
          <h2 className="grading-report-title">每题正确率</h2>
          <table className="grading-table">
            <thead>
              <tr>
                <th scope="col">题号</th>
                <th scope="col">得分</th>
                <th scope="col">正确率</th>
                <th scope="col"><span className="sr-only">图示</span></th>
              </tr>
            </thead>
            <tbody>
              {report.questions.map((question) => (
                <tr key={question.questionId} data-question-id={question.questionId}>
                  <td>第 {numberOf.get(question.questionId) ?? question.position} 题</td>
                  <td className="num">
                    {formatScore(question.earned)} / {formatScore(question.maximum)}
                  </td>
                  <td>
                    <RateCell rate={question.rate} />
                  </td>
                  <td className="grading-bar-cell">
                    <RateBar rate={question.rate} />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </section>

        <section className="card" aria-label="每知识点正确率">
          <h2 className="grading-report-title">每知识点正确率</h2>
          {report.tags.length === 0 ? (
            <EmptyState title="题目没有知识点标签" />
          ) : (
            <table className="grading-table">
              <thead>
                <tr>
                  <th scope="col">知识点</th>
                  <th scope="col">正确率</th>
                  <th scope="col"><span className="sr-only">操作</span></th>
                </tr>
              </thead>
              <tbody>
                {report.tags.map((tag) => (
                  <tr key={tag.tag} data-tag={tag.tag}>
                    <td>{tag.tag}</td>
                    <td>
                      <RateCell rate={tag.rate} />
                    </td>
                    <td>
                      <Link className="grading-bank-link" to={bankLinkForTag(tag.tag)}>
                        去题库找题
                      </Link>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </section>
      </div>
    </div>
  );
}
