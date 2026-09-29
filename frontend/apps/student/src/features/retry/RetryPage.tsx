/**
 * `/assignments/:submissionId/retries`：一份作业的重练记录页（docs/plan/13c）。
 *
 * 三块：设置说明（题目来源、答案何时公布，练习不计入作业成绩）→ 开始 / 继续（未解锁时说明原因）→ 历次记录。
 * 练习作答、判题、回顾都在 `/practice/:sessionId`（同自主练习的会话页）。
 */
import { ApiError, useMyAssignments, useMyRetries, useStartMyRetry } from "@jianti/api-client";
import { EmptyState, SkeletonRows } from "@jianti/ui";
import { ArrowLeft, Lock, RotateCcw } from "lucide-react";
import { useState } from "react";
import { Link, useNavigate, useParams } from "react-router";

import "../results/learning.css";
import "./retry.css";
import { attemptNumber, formatMoment, lockedMessage, openAttempt, QUESTION_MODE_LABEL, REVEAL_LABEL } from "./retryView";

export function RetryPage() {
  const { submissionId = "" } = useParams();
  const navigate = useNavigate();
  const query = useMyRetries(submissionId || null);
  const assignments = useMyAssignments();
  const start = useStartMyRetry();
  const [error, setError] = useState<string | null>(null);
  const title = assignments.data?.find((item) => item.submissionId === submissionId)?.title ?? "这份作业";

  if (query.isPending) {
    return (
      <div className="sl-page">
        <SkeletonRows rows={3} variant="doc" label="正在加载重练记录" />
      </div>
    );
  }
  if (query.isError) {
    const missing = query.error instanceof ApiError && query.error.code === "not_found";
    return (
      <div className="sl-page">
        <div className="sl-card">
          <EmptyState
            title={missing ? "找不到这份作业" : "重练记录没加载出来"}
            description={missing ? "可能链接不对，回到作业列表看看。" : "网络好像不太稳定，稍后刷新一下。"}
            action={
              <Link className="btn" to="/">
                回到作业
              </Link>
            }
          />
        </div>
      </div>
    );
  }

  const data = query.data;
  const resume = openAttempt(data.attempts);
  const locked = data.unlocked ? null : lockedMessage(data.reason ?? "not_revealed", data.revealAt);

  function go() {
    setError(null);
    start.mutate(submissionId, {
      onSuccess: (session) => navigate(`/practice/${encodeURIComponent(session.id)}`),
      onError: (reason) =>
        setError(
          reason instanceof ApiError && reason.code === "retry_unavailable"
            ? "现在还不能重练，刷新一下页面看看最新状态。"
            : "没能开始，稍后再试一次。",
        ),
    });
  }

  return (
    <div className="sl-page sr-page" data-page="retry">
      <Link className="sr-back" to="/">
        <ArrowLeft size={16} aria-hidden="true" />
        回到作业
      </Link>
      <div className="sl-head">
        <div>
          <h1>重练 · {title}</h1>
          <p className="sl-sum">
            <span className="sl-pip sky">练习成绩不计入作业成绩</span>
            <span className="sl-pip">题目：{QUESTION_MODE_LABEL[data.settings.questionMode]}</span>
            <span className="sl-pip">答案公布：{REVEAL_LABEL[data.settings.reveal]}</span>
          </p>
        </div>
      </div>

      {locked ? (
        <section className="sl-card sr-locked" data-retry-locked={data.reason ?? ""}>
          <Lock size={22} aria-hidden="true" />
          <div>
            <b>{locked.title}</b>
            <p className="sl-muted">{locked.detail}</p>
          </div>
        </section>
      ) : (
        <section className="sl-card sr-start">
          <div>
            <b>{resume ? "上次有一次没做完" : "把这份作业再练一遍"}</b>
            <p className="sl-muted">
              {data.settings.questionMode === "swap"
                ? "每次会给你换一批相似的题，做完立刻看对错和答案。"
                : "做的还是原来的题，做完立刻看对错和答案。"}
              答错的题会进错题本。
            </p>
          </div>
          <button type="button" className="btn btn-act btn-lg" disabled={start.isPending} data-start-retry onClick={go}>
            <RotateCcw size={16} aria-hidden="true" />
            {start.isPending ? "正在准备…" : resume ? "继续上次的" : "开始重练"}
          </button>
          {error ? (
            <p className="sl-error" role="alert">
              {error}
            </p>
          ) : null}
        </section>
      )}

      <div className="sl-section-head sl-section">
        <h2>
          重练记录<small>{data.attempts.length} 次</small>
        </h2>
      </div>
      {data.attempts.length === 0 ? (
        <div className="sl-card">
          <EmptyState title="还没有重练过" description="开始一次，做完会记在这里。" />
        </div>
      ) : (
        <ul className="sl-card sr-list" aria-label="重练记录">
          {data.attempts.map((attempt, index) => (
            <li key={attempt.id} data-attempt={attempt.id} data-finished={attempt.finishedAt ? "true" : "false"}>
              <b>第 {attemptNumber(data.attempts.length, index)} 次</b>
              <span className="sl-muted">{formatMoment(attempt.finishedAt ?? attempt.startedAt)}</span>
              <span className="sr-grow" />
              {attempt.finishedAt ? (
                <>
                  <span className="sr-score">
                    答对 {attempt.score.correct} / {attempt.score.total}
                  </span>
                  <Link className="btn btn-sm btn-ghost" to={`/practice/${encodeURIComponent(attempt.id)}`}>
                    回顾
                  </Link>
                </>
              ) : (
                <>
                  <span className="tag sl-sky">没做完</span>
                  {data.unlocked ? (
                    <Link className="btn btn-sm" to={`/practice/${encodeURIComponent(attempt.id)}`}>
                      继续
                    </Link>
                  ) : null}
                </>
              )}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
