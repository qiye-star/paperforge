/**
 * 「重练」页签（docs/plan/13c）：学生交卷、答案公布后重复练习的情况。
 *
 * - 顶部：交后重练的设置（开关 / 答案何时公布 / 原题·换题），改完点保存；
 * - 汇总表：每名学生的重练次数、最近一次与最高一次（答对 x / 共 y），点学生展开逐次逐题；
 * - 每题正确率：按原题位置汇总，换题模式下被替换的题也算在原位置上。
 *
 * 老师不受「答案何时公布」限制，随时能看到对错、标准答案和学生作答；这些都是练习成绩，**不计入作业成绩**，
 * 页面上始终标注。只读：不能改分、不能删记录。用中性色，不上红圈（红圈只表示「待复核」）。
 */
import {
  useAssignmentRetries,
  useAssignmentRetryQuestions,
  useAssignmentStudentRetries,
  useSetAssignmentRetrySettings,
  type AssignmentDetail,
  type RetryStudentRow,
} from "@jianti/api-client";
import { Checkbox, EmptyState, MathText, SegmentedControl, SkeletonRows, useToast } from "@jianti/ui";
import { useState } from "react";

import { describeGradingError, formatRate } from "./gradingModel";
import {
  RETRY_MODE_OPTIONS,
  RETRY_REVEAL_OPTIONS,
  formatRetryScore,
  type RetryMode,
  type RetryReveal,
} from "./retryModel";

export interface RetryViewProps {
  assignment: AssignmentDetail;
  items: readonly AssignmentDetail["items"][number][];
  closed: boolean;
}

export function RetryView({ assignment, items }: RetryViewProps) {
  const assignmentId = assignment.id;
  const students = useAssignmentRetries(assignmentId);
  const questions = useAssignmentRetryQuestions(assignmentId);
  const [openStudent, setOpenStudent] = useState<string | null>(null);

  return (
    <div className="grading-retry" data-testid="grading-retry">
      <RetrySettings assignment={assignment} />
      <p className="grading-retry-note" role="note">
        重练是学生交卷、答案公布后的练习，成绩<b>不计入作业成绩</b>，只作参考。
      </p>

      {students.isError ? (
        <p className="grading-inline-error" role="alert">
          {describeGradingError(students.error)}
        </p>
      ) : students.isPending ? (
        <SkeletonRows rows={3} variant="doc" label="正在加载重练情况" />
      ) : students.data.length === 0 ? (
        <EmptyState title="这份作业还没有学生" description="班里有学生之后，他们的重练情况会出现在这里。" />
      ) : (
        <section className="card grading-retry-table" aria-label="每名学生的重练">
          <table>
            <thead>
              <tr>
                <th scope="col">学生</th>
                <th scope="col" className="num">重练次数</th>
                <th scope="col">最近一次</th>
                <th scope="col">最高一次</th>
              </tr>
            </thead>
            <tbody>
              {students.data.map((row) => (
                <StudentRows
                  key={row.studentId}
                  row={row}
                  assignmentId={assignmentId}
                  open={openStudent === row.studentId}
                  onToggle={() => setOpenStudent(openStudent === row.studentId ? null : row.studentId)}
                />
              ))}
            </tbody>
          </table>
        </section>
      )}

      <section className="card grading-retry-questions" aria-label="每题重练正确率">
        <h3>每题重练正确率</h3>
        {questions.isPending ? (
          <SkeletonRows rows={2} variant="doc" label="正在加载每题正确率" />
        ) : questions.isError ? (
          <p className="grading-inline-error" role="alert">
            {describeGradingError(questions.error)}
          </p>
        ) : (
          <ul>
            {questions.data.map((stat) => {
              const number = items.find((item) => item.questionId === stat.questionId)?.snapshot.number ?? String(stat.position + 1);
              const rate = stat.attempted > 0 ? stat.correct / stat.attempted : null;
              return (
                <li key={stat.questionId} data-retry-question={stat.questionId}>
                  <span>第 {number} 题</span>
                  <span className="grading-bar" aria-hidden="true">
                    <i style={{ width: `${Math.round((rate ?? 0) * 100)}%` }} />
                  </span>
                  <b>{rate === null ? "暂无数据" : formatRate(rate)}</b>
                  <small className="muted">
                    答 {stat.attempted} 次{stat.swapped > 0 ? ` · 其中 ${stat.swapped} 次换了题` : ""}
                  </small>
                </li>
              );
            })}
          </ul>
        )}
      </section>
    </div>
  );
}

function RetrySettings({ assignment }: { assignment: AssignmentDetail }) {
  const toast = useToast();
  const save = useSetAssignmentRetrySettings();
  const [enabled, setEnabled] = useState(assignment.retryEnabled);
  const [reveal, setReveal] = useState<RetryReveal>(assignment.retryReveal);
  const [mode, setMode] = useState<RetryMode>(assignment.retryQuestionMode);
  const dirty =
    enabled !== assignment.retryEnabled || reveal !== assignment.retryReveal || mode !== assignment.retryQuestionMode;

  return (
    <section className="card grading-retry-settings" aria-label="交后重练设置">
      <Checkbox checked={enabled} onChange={setEnabled} label="允许学生交卷、答案公布后重复练习" />
      <div className="grading-retry-fields" aria-disabled={!enabled}>
        <div>
          <span>答案何时对学生可见</span>
          <SegmentedControl
            id="retry-reveal"
            role="radiogroup"
            ariaLabel="答案何时对学生可见"
            value={reveal}
            options={RETRY_REVEAL_OPTIONS}
            onChange={setReveal}
          />
        </div>
        <div>
          <span>重练用的题</span>
          <SegmentedControl
            id="retry-mode"
            role="radiogroup"
            ariaLabel="重练用的题"
            value={mode}
            options={RETRY_MODE_OPTIONS}
            onChange={setMode}
          />
        </div>
      </div>
      <p className="muted grading-retry-hint">
        答案公布之前学生不能重练。「截止时间过后」没设截止时间的作业，按「老师发布成绩后」处理。
      </p>
      <button
        type="button"
        className="btn btn-primary"
        data-retry-save
        disabled={!dirty || save.isPending}
        onClick={() =>
          save.mutate(
            { assignmentId: assignment.id, settings: { enabled, reveal, questionMode: mode } },
            {
              onSuccess: () => toast({ kind: "done", text: "已保存重练设置" }),
              onError: (error) => toast({ kind: "notice", text: describeGradingError(error) }),
            },
          )
        }
      >
        {save.isPending ? "正在保存…" : "保存设置"}
      </button>
    </section>
  );
}

function StudentRows({
  row,
  assignmentId,
  open,
  onToggle,
}: {
  row: RetryStudentRow;
  assignmentId: string;
  open: boolean;
  onToggle: () => void;
}) {
  return (
    <>
      <tr data-retry-student={row.studentId}>
        <th scope="row">
          {row.attempts > 0 ? (
            <button type="button" className="grading-linkish" aria-expanded={open} onClick={onToggle}>
              {row.name}
            </button>
          ) : (
            row.name
          )}
        </th>
        <td className="num">{row.attempts}</td>
        <td>{formatRetryScore(row.latest)}</td>
        <td>{formatRetryScore(row.best)}</td>
      </tr>
      {open ? (
        <tr className="grading-retry-detail-row">
          <td colSpan={4}>
            <StudentDetail assignmentId={assignmentId} studentId={row.studentId} />
          </td>
        </tr>
      ) : null}
    </>
  );
}

function StudentDetail({ assignmentId, studentId }: { assignmentId: string; studentId: string }) {
  const query = useAssignmentStudentRetries(assignmentId, studentId);
  if (query.isPending) return <SkeletonRows rows={2} variant="doc" label="正在加载" />;
  if (query.isError) {
    return (
      <p className="grading-inline-error" role="alert">
        {describeGradingError(query.error)}
      </p>
    );
  }
  return (
    <div className="grading-retry-detail" data-retry-detail={studentId}>
      {query.data.attempts.map((attempt, index) => (
        <details key={attempt.id} open={index === 0}>
          <summary>
            第 {query.data.attempts.length - index} 次 · {attempt.finishedAt ? formatRetryScore(attempt.score) : "没做完"}
            {attempt.finishedAt ? <small className="muted"> · {new Date(attempt.finishedAt).toLocaleString("zh-CN")}</small> : null}
          </summary>
          <ol>
            {attempt.questions.map((entry) => (
              <li key={`${attempt.id}-${entry.position}`} data-correct={String(entry.correct)}>
                <div className="grading-retry-q">
                  <MathText text={entry.question.stem} />
                  {entry.origin === "swapped" ? <span className="tag">换题</span> : null}
                </div>
                <div className="grading-retry-a">
                  学生答：
                  {entry.answer?.choiceKeys?.length ? entry.answer.choiceKeys.join("、") : entry.answer?.text || "没作答"}
                  {" · "}
                  {entry.correct === true ? "答对" : entry.correct === false ? "答错" : "未判定"}
                </div>
                <div className="grading-retry-a muted">
                  标准答案：{entry.question.answer ? <MathText text={entry.question.answer} /> : "—"}
                </div>
              </li>
            ))}
          </ol>
        </details>
      ))}
    </div>
  );
}
