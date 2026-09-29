/**
 * `/practice/:sessionId`：练习会话（学生端设计稿「自主练习」画板的作答 / 小结）。
 *
 * 三个阶段（`sessionPhase`，以后端 `status` 为准）：
 * 1. 作答中：一屏一题，选择题「选中即圈」，填空写文本（`$…$` 公式实时预览）；最后一题「交卷」；
 * 2. 等你确认（R27 两轮交卷的中间态）：第一轮交卷后有填空和标准答案写法不同 → 会话**没结束**、作答已锁定，
 *    逐题亮出标准答案，学生对每道待确认的题点「我做对了 / 我做错了」，全部点完才能「确认，完成练习」；
 * 3. 已完成：做对数环（每次练习只揭晓一次）+ 逐题对错、标准答案、解析。
 *
 * 「你的答案」以后端回显的 `PracticeSessionOut.answers` 为准（第一轮起锁定），刷新后停在「等你确认」也看得到；
 * 刚交完一轮、重取还没回来时先用本页组件状态里的作答。
 */
import { ApiError, usePracticeSession, useSubmitPractice, type PracticeResult, type PracticeSession } from "@jianti/api-client";
import { toggleChoice } from "@jianti/domain";
import { BRAND_LOOP_PATH, ConfirmDialog, EmptyState, MathText, SkeletonRows } from "@jianti/ui";
import { Lightbulb } from "lucide-react";
import { useMemo, useState } from "react";
import { Link, useParams } from "react-router";

import "../results/learning.css";
import { AnswerView, OptionList, QMark, QuestionStem, TypeTag } from "../results/QuestionView";
import { answerKeys } from "../results/resultKind";
import { useRevealOnce } from "../results/revealOnce";
import { ScoreRing } from "../results/ScoreRing";
import "./practice.css";
import {
  buildFirstRoundBody,
  buildSelfJudgeBody,
  echoedAnswers,
  isAnswered,
  sessionModeLabel,
  practiceErrorMessage,
  sessionPhase,
  type LocalAnswer,
} from "./practiceModel";

type Item = PracticeSession["questions"][number];
type ResultItem = PracticeResult["items"][number];

export function PracticeSessionPage() {
  const { sessionId = "" } = useParams();
  const query = usePracticeSession(sessionId || null);

  if (query.isPending) {
    return (
      <div className="sl-page">
        <SkeletonRows rows={3} variant="question" label="正在加载练习" />
      </div>
    );
  }
  if (query.isError) {
    const missing = query.error instanceof ApiError && query.error.code === "not_found";
    return (
      <div className="sl-page">
        <div className="sl-card">
          <EmptyState
            title={missing ? "找不到这次练习" : "练习没加载出来"}
            description={missing ? "可能链接不对，回到自主练习重新开一组吧。" : "网络好像不太稳定，稍后刷新一下。"}
            action={
              <Link className="btn" to="/practice">
                回到自主练习
              </Link>
            }
          />
        </div>
      </div>
    );
  }
  return <SessionView key={query.data.id} session={query.data} />;
}

function SessionView({ session }: { session: PracticeSession }) {
  const submit = useSubmitPractice();
  const [answers, setAnswers] = useState<Record<string, LocalAnswer>>({});
  const [index, setIndex] = useState(0);
  const [judged, setJudged] = useState<Record<string, boolean | undefined>>({});
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const questions = useMemo(() => [...session.questions].sort((a, b) => a.position - b.position), [session.questions]);
  // 刚交完卷、重取还没回来时先用这次交卷的返回值（两者同形）。
  const results = submit.data ?? session.results;
  const phase = sessionPhase({ status: session.status, results });
  const resultById = useMemo(() => new Map((results?.items ?? []).map((item) => [item.questionId, item])), [results]);
  // 交过卷之后展示的作答：后端回显优先（锁定的那份），没回显的题退回本页状态。
  const shownAnswers = useMemo(() => ({ ...answers, ...echoedAnswers(session.answers) }), [answers, session.answers]);

  function send(body: Parameters<typeof submit.mutate>[0]["body"]) {
    setError(null);
    submit.mutate({ sessionId: session.id, body }, { onError: (reason) => setError(practiceErrorMessage(reason)) });
  }

  // 作业重练：返回去向是那份作业的重练记录页，不是自主练习。
  const backTo = session.retrySubmissionId
    ? `/assignments/${encodeURIComponent(session.retrySubmissionId)}/retries`
    : "/practice";
  const backLabel = session.retrySubmissionId ? "回到重练记录" : "回到自主练习";

  if (questions.length === 0) {
    return (
      <div className="sl-page">
        <div className="sl-card">
          <EmptyState
            title="这组练习里没有题了"
            description="题目可能刚被老师收回。回到自主练习重新开一组吧。"
            action={
              <Link className="btn" to={backTo}>
                {backLabel}
              </Link>
            }
          />
        </div>
      </div>
    );
  }

  const title = sessionModeLabel(session.mode);

  if (phase === "answering") {
    const safeIndex = Math.min(index, questions.length - 1);
    const item = questions[safeIndex] as Item;
    const unanswered = questions.filter((question) => !isAnswered(answers[question.questionId])).length;
    const last = safeIndex === questions.length - 1;
    const submitFirst = () => {
      setConfirmOpen(false);
      send(buildFirstRoundBody(questions.map((question) => question.questionId), answers));
    };
    return (
      <div className="sl-page sp-doing" data-phase="answering">
        <div className="sp-dots" aria-label="练习进度">
          {questions.map((question, position) => (
            <i
              key={question.questionId}
              className={position === safeIndex ? "c" : isAnswered(answers[question.questionId]) ? "a" : ""}
            />
          ))}
          <span>
            第 {safeIndex + 1} / {questions.length} 道 · {title}
          </span>
        </div>
        <article className="sl-card sp-pq" data-question={item.questionId}>
          <div className="sp-pq-meta">
            <TypeTag type={item.question.type} />
            <small>练习不计入成绩</small>
          </div>
          <QuestionStem question={item.question} />
          <AnswerControl
            item={item}
            value={answers[item.questionId]}
            onChange={(next) => setAnswers((current) => ({ ...current, [item.questionId]: next }))}
          />
          <div className="sp-pnav">
            <button type="button" className="btn btn-ghost" disabled={safeIndex === 0} onClick={() => setIndex(safeIndex - 1)}>
              上一题
            </button>
            <span className="sp-grow" />
            {last ? (
              <button
                type="button"
                className="btn btn-act"
                disabled={submit.isPending}
                data-submit-practice
                onClick={() => (unanswered > 0 ? setConfirmOpen(true) : submitFirst())}
              >
                {submit.isPending ? "正在交卷…" : "交卷"}
              </button>
            ) : (
              <button type="button" className="btn btn-act" onClick={() => setIndex(safeIndex + 1)}>
                下一题
              </button>
            )}
          </div>
          {error ? (
            <p className="sl-error" role="alert">
              {error}
            </p>
          ) : null}
        </article>
        <ConfirmDialog
          open={confirmOpen}
          title="还有题没做，要交卷吗？"
          message={`还有 ${unanswered} 道没做，交卷后没做的算没做对。`}
          confirmLabel="交卷"
          cancelLabel="接着做"
          onConfirm={submitFirst}
          onCancel={() => setConfirmOpen(false)}
        />
      </div>
    );
  }

  const items = results?.items ?? [];

  if (phase === "confirming") {
    const pendingIds = items.filter((item) => item.needsSelfJudge && item.correct === null).map((item) => item.questionId);
    const body = buildSelfJudgeBody(pendingIds, judged);
    return (
      <div className="sl-page sp-review-page" data-phase="confirming">
        <section className="sl-card sp-confirm" aria-live="polite">
          <span className="tag sl-sky">等你确认</span>
          <h2>有 {pendingIds.length} 道题需要你自己判断</h2>
          <p>你的写法和标准答案不完全一样。对照标准答案，告诉我们这道题你做对了没有；全部确认完，这次练习才算完成。</p>
        </section>
        <ReviewList
          questions={questions}
          resultById={resultById}
          answers={shownAnswers}
          judging={{ judged, onJudge: (id, value) => setJudged((current) => ({ ...current, [id]: value })) }}
        />
        <div className="sp-confirm-bar">
          <span className="sl-muted">
            已确认 {pendingIds.filter((id) => judged[id] !== undefined).length} / {pendingIds.length} 道
          </span>
          <button
            type="button"
            className="btn btn-act"
            disabled={!body || submit.isPending}
            data-confirm-self-judge
            onClick={() => body && send(body)}
          >
            {submit.isPending ? "正在提交…" : "确认，完成练习"}
          </button>
        </div>
        {error ? (
          <p className="sl-error" role="alert">
            {error}
          </p>
        ) : null}
      </div>
    );
  }

  return <FinishedView session={session} backTo={backTo} questions={questions} items={items} resultById={resultById} answers={shownAnswers} />;
}

function AnswerControl({ item, value, onChange }: { item: Item; value: LocalAnswer | undefined; onChange: (next: LocalAnswer) => void }) {
  const question = item.question;
  if (question.type === "single" || question.type === "multiple") {
    const keys = value?.choiceKeys ?? [];
    const type = question.type;
    return (
      <div className="sp-opts" role={type === "single" ? "radiogroup" : "group"} aria-label="选项">
        {type === "multiple" ? <p className="sl-muted sp-multi-hint">多选题：选出所有正确的选项</p> : null}
        {question.options.map((option) => {
          const on = keys.includes(option.key);
          const optionAssets = question.assets.filter((asset) => asset.role === "option" && asset.optionKey === option.key);
          return (
            <button
              key={option.key}
              type="button"
              className={on ? "sp-opt on" : "sp-opt"}
              role={type === "single" ? "radio" : "checkbox"}
              aria-checked={on}
              data-option={option.key}
              onClick={() => onChange({ choiceKeys: toggleChoice(type, keys, option.key) })}
            >
              <span className="sp-key">
                {option.key}
                {on ? (
                  <svg viewBox="0 0 100 100" aria-hidden="true">
                    <path className="st-loop draw" pathLength={1} d={BRAND_LOOP_PATH} />
                  </svg>
                ) : null}
              </span>
              <span className="sp-opt-text">
                <MathText text={option.content} />
                {optionAssets.map((asset) => (
                  <img key={asset.url} src={asset.url} alt="" loading="lazy" />
                ))}
              </span>
            </button>
          );
        })}
      </div>
    );
  }
  const text = value?.text ?? "";
  return (
    <div className="sp-fill">
      <label>
        <span>你的答案</span>
        {question.type === "answer" ? (
          <textarea
            value={text}
            rows={6}
            maxLength={5000}
            placeholder="把解答写在这里；公式可以写成 $x^2$。交卷后对照标准答案，自己判断对不对"
            data-fill-input
            onChange={(event) => onChange({ text: event.target.value })}
          />
        ) : (
          <input
            type="text"
            value={text}
            maxLength={5000}
            placeholder="填在这里；公式可以写成 $x^2$"
            data-fill-input
            onChange={(event) => onChange({ text: event.target.value })}
          />
        )}
      </label>
      {text.includes("$") ? (
        <p className="sp-preview">
          <small>预览</small>
          <MathText text={text} />
        </p>
      ) : null}
    </div>
  );
}

function verdictOf(result: ResultItem | undefined): "right" | "miss" | "pending" {
  if (!result) return "miss";
  if (result.correct === true) return "right";
  if (result.correct === false) return "miss";
  return "pending";
}

function ReviewList({
  questions,
  resultById,
  answers,
  judging,
}: {
  questions: Item[];
  resultById: Map<string, ResultItem>;
  answers: Record<string, LocalAnswer>;
  judging?: { judged: Record<string, boolean | undefined>; onJudge: (id: string, value: boolean) => void };
}) {
  return (
    <ol className="sp-review-list">
      {questions.map((item, position) => {
        const result = resultById.get(item.questionId);
        const verdict = verdictOf(result);
        const mine = answers[item.questionId];
        const standard = result?.standardAnswer ?? null;
        const pending = verdict === "pending" && Boolean(result?.needsSelfJudge);
        const judgedValue = judging?.judged[item.questionId];
        return (
          <li key={item.questionId} className="sl-card sp-rv" data-review={item.questionId} data-verdict={verdict}>
            <div className="sp-rv-head">
              <QMark number={String(position + 1)} kind={verdict === "pending" ? undefined : verdict} />
              <TypeTag type={item.question.type} />
              {verdict === "right" ? <span className="tag sl-right">做对了</span> : null}
              {verdict === "miss" ? <span className="tag sl-miss">没做对</span> : null}
              {verdict === "pending" ? <span className="tag sl-sky">等你确认</span> : null}
            </div>
            <QuestionStem question={item.question} />
            <OptionList question={item.question} mine={mine?.choiceKeys ?? []} correct={answerKeys(standard, item.question.type)} />
            <div className="sl-cmp">
              <div className={verdict === "miss" ? "mine miss" : "mine"}>
                <small>你的答案</small>
                <AnswerView choiceKeys={mine?.choiceKeys} text={mine?.text} />
              </div>
              <div className={standard ? "std" : "std none"}>
                <small>标准答案</small>
                <p>{standard ? <MathText text={standard} /> : "—"}</p>
              </div>
            </div>
            {result?.analysis ? (
              <div className="sl-explain">
                <Lightbulb size={18} aria-hidden="true" />
                <p>
                  <b>解析</b>
                  <MathText text={result.analysis} />
                </p>
              </div>
            ) : null}
            {pending && judging ? (
              <div className="sp-judge" role="group" aria-label="这道题你做对了吗">
                <span>对照标准答案，这道题你：</span>
                <button
                  type="button"
                  className="btn btn-sm sp-judge-right"
                  aria-pressed={judgedValue === true}
                  data-judge="right"
                  onClick={() => judging.onJudge(item.questionId, true)}
                >
                  我做对了
                </button>
                <button
                  type="button"
                  className="btn btn-sm sp-judge-miss"
                  aria-pressed={judgedValue === false}
                  data-judge="miss"
                  onClick={() => judging.onJudge(item.questionId, false)}
                >
                  我做错了
                </button>
              </div>
            ) : null}
          </li>
        );
      })}
    </ol>
  );
}

function FinishedView({
  session,
  backTo,
  questions,
  items,
  resultById,
  answers,
}: {
  session: PracticeSession;
  backTo: string;
  questions: Item[];
  items: ResultItem[];
  resultById: Map<string, ResultItem>;
  answers: Record<string, LocalAnswer>;
}) {
  const reveal = useRevealOnce(`practice:${session.id}`);
  const total = questions.length;
  const right = items.filter((item) => item.correct === true).length;
  const wrong = total - right;
  return (
    <div className="sl-page sp-review-page" data-phase="finished">
      <section className="sl-card sp-fin" aria-label="练习小结">
        <ScoreRing rate={total > 0 ? right / total : 0} size={170} reveal={reveal} label={`做对 ${right} 道，共 ${total} 道`}>
          <b className="sp-fin-num" data-right-count>
            {right} / {total}
          </b>
          <span>做对</span>
        </ScoreRing>
        <h2>练完了，这次做对 {right} 道</h2>
        {wrong > 0 ? <p className="sl-muted">没做对的 {wrong} 道已经放进错题本，之后可以在错题本里重做。</p> : <p className="sl-muted">全部做对了！</p>}
        <div className="sp-fin-acts">
          <Link className="btn btn-act" to={backTo}>
            {session.retrySubmissionId ? "回到重练记录" : "再练一组"}
          </Link>
          <Link className="btn" to="/mistakes">
            看错题本
          </Link>
        </div>
      </section>
      <div className="sl-section-head sl-section">
        <h2>
          逐题看看<small>标准答案和解析</small>
        </h2>
      </div>
      <ReviewList questions={questions} resultById={resultById} answers={answers} />
    </div>
  );
}
