/**
 * 在线作答 `/assignments/:submissionId`（docs/rebuild/13 Task 17、学生端设计稿「在线作答」画板）：壳外专注模式。
 *
 * 组件树：
 *   AnsweringPage（取数：useMySubmission；未开始的作业进来先 startMySubmission）
 *   └─ StageScope（学段刻度）
 *      └─ AnswerWorkspace（.app-frame 同款网格，模块色天青）
 *         ├─ FocusBar（磨砂顶栏）：退出作答、标题、已答 x / N、SaveStatus「已自动保存 hh:mm:ss」、Countdown 剩余时间、交卷
 *         ├─ AnswerSheet（左侧答题卡）：按题型分组的题号格子（已答 / 未答 / 当前 / 标记）
 *         ├─ 中间：只读提示条 + QuestionCard（逐题）；交卷成功后换成 SubmittedView（圈题绿勾一笔画出）
 *         └─ SubmitDialog（09c Dialog）：列出未答题（点了跳过去）与「第 N 题有 M 张照片没传上去」（可回去重试或仍然交卷）；
 *            先 await flush()，reject 就提示「保存失败，请重试」并中止
 *
 * 只读：作业关闭 / 过了截止 / 已交卷（进来时由 `closed`/`pastDue`/`status` 判断，写接口回 409 时按 `error.code` 切换）。
 *
 * 倒计时到点（M6）：本机时钟可能快于服务端，**不在本机直接锁死**。到点时先 flush 草稿，再重取作答视图
 * （`pastDue` 按服务端时钟算）；这期间显示「已到截止时间」提示，保存 / 交卷请求照常发——服务端回
 * `assignment_past_due`（或重取到 `pastDue = true`）才切只读。
 */
import {
  ApiError,
  invalidateMySubmission,
  useMySubmission,
  useStartMySubmission,
  useSubmitMySubmission,
  type AnswerResult,
  type MySubmission,
  type SubmitResult,
} from "@jianti/api-client";
import { BRAND_LOOP_PATH, Dialog, EmptyState, LoopMark } from "@jianti/ui";
import { ArrowLeft, Check, Clock } from "lucide-react";
import { useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Link, useNavigate, useParams } from "react-router";

import { StageScope } from "../../stage";
import "./answering.css";
import {
  formatCountdown,
  formatHms,
  groupByType,
  isAnswered,
  latestAnsweredAt,
  type AnswerImage,
  type LocalDraft,
  type SubmissionItem,
} from "./answerModel";
import { QuestionCard } from "./QuestionCard";
import { readonlyCodeOf, useAnswerDraft, type ReadonlyCode, type SaveState } from "./useAnswerDraft";

const READONLY_MESSAGE: Record<ReadonlyCode, string> = {
  assignment_closed: "老师已经关闭了这份作业，现在只能查看，不能再改。",
  assignment_past_due: "已经过了截止时间，现在只能查看，不能再改。",
  resource_not_writable: "这份作业已经交卷了，现在只能查看。",
};

const SOON_MS = 6 * 60 * 60 * 1000;

function initialReadonly(submission: MySubmission): ReadonlyCode | null {
  if (submission.closed) return "assignment_closed";
  if (submission.pastDue) return "assignment_past_due";
  if (submission.status === "grading" || submission.status === "published") return "resource_not_writable";
  return null;
}

// ---- 标记（只在本机，不上服务端）----

function flagStorageKey(submissionId: string): string {
  return `jianti.student.flags.${submissionId}`;
}

function readFlags(submissionId: string): Set<string> {
  try {
    const raw = window.localStorage.getItem(flagStorageKey(submissionId));
    const parsed: unknown = raw ? JSON.parse(raw) : [];
    return new Set(Array.isArray(parsed) ? parsed.filter((value): value is string => typeof value === "string") : []);
  } catch {
    return new Set();
  }
}

function writeFlags(submissionId: string, flags: ReadonlySet<string>): void {
  try {
    window.localStorage.setItem(flagStorageKey(submissionId), JSON.stringify([...flags]));
  } catch {
    // 本机存不了就只在这次打开时有效。
  }
}

// ---- 顶栏小件 ----

function SaveStatus({ state, fallback }: { state: SaveState; fallback: Date | null }) {
  let text: string;
  let tone = "";
  if (state.kind === "saving") text = "正在保存…";
  else if (state.kind === "saved") text = `已自动保存 ${formatHms(state.at)}`;
  else if (state.kind === "failed") {
    text = "这次没保存上，稍后会自动再试";
    tone = " failed";
  } else text = fallback ? `已自动保存 ${formatHms(fallback)}` : "每 10 秒自动保存";
  return (
    <span className={`ans-saved${tone}`} data-save-status={state.kind} aria-live="polite">
      <Check size={16} aria-hidden="true" />
      {text}
    </span>
  );
}

function Countdown({ dueAt, onExpire }: { dueAt: string; onExpire: () => void }) {
  const [now, setNow] = useState(() => Date.now());
  const expireRef = useRef(onExpire);
  useEffect(() => {
    expireRef.current = onExpire;
  });
  const due = Date.parse(dueAt);
  const left = due - now;
  useEffect(() => {
    if (left <= 0) {
      expireRef.current();
      return;
    }
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [left <= 0]); // eslint-disable-line react-hooks/exhaustive-deps -- 只在「到点」这一刻切换
  const text = formatCountdown(left);
  return (
    <span className={left > 0 && left < SOON_MS ? "ans-timer soon" : "ans-timer"} data-countdown>
      <Clock size={14} aria-hidden="true" />
      {text ? <>还剩 <span className="num">{text}</span></> : "已到截止时间"}
    </span>
  );
}

// ---- 答题卡 ----

function AnswerSheet({
  items,
  current,
  answered,
  flags,
  onGo,
}: {
  items: readonly SubmissionItem[];
  current: number;
  answered: (index: number) => boolean;
  flags: ReadonlySet<string>;
  onGo: (index: number) => void;
}) {
  const sections = useMemo(() => groupByType(items), [items]);
  return (
    <aside className="ans-rail glass" aria-label="答题卡">
      <h3>答题卡</h3>
      {sections.map((section) => (
        <div key={section.type} className="ans-map-sec">
          <small>{section.label}（{section.indexes.length} 道）</small>
          <div className="ans-map">
            {section.indexes.map((index) => {
              const questionId = items[index]?.questionId ?? String(index);
              const done = answered(index);
              const flagged = flags.has(questionId);
              const classes = ["ans-cell", index === current ? "cur" : done ? "done" : "", flagged ? "flag" : ""].filter(Boolean).join(" ");
              return (
                <button
                  key={questionId}
                  type="button"
                  className={classes}
                  data-cell={index}
                  data-state={done ? "done" : "todo"}
                  aria-current={index === current ? "step" : undefined}
                  aria-label={`第 ${index + 1} 题 ${done ? "已作答" : "还没做"}${flagged ? "，已标记" : ""}`}
                  onClick={() => onGo(index)}
                >
                  {index + 1}
                </button>
              );
            })}
          </div>
        </div>
      ))}
      <div className="ans-legend">
        <span><i className="lg-done" />已作答</span>
        <span><i className="lg-todo" />还没做</span>
        <span><i className="lg-flag" />标记了，回头再看</span>
      </div>
      <div className="ans-rail-foot">
        <b>每 10 秒自动保存</b>
        写到一半离开也没关系，回来接着做。
      </div>
    </aside>
  );
}

// ---- 交卷之后 ----

function SubmittedView({ result, answered, total, at }: { result: SubmitResult; answered: number; total: number; at: Date }) {
  const message = result.pendingCount > 0
    ? result.autoScoredCount > 0
      ? "选择题已经判好了；其余的题老师批改完，会在「成绩」里告诉你。"
      : "老师批改完，会在「成绩」里告诉你。"
    : "老师确认后，会在「成绩」里告诉你。";
  return (
    <div className="ans-done" data-submitted>
      <svg viewBox="0 0 100 100" aria-hidden="true" focusable="false">
        <path className="st-loop draw ans-done-loop" d={BRAND_LOOP_PATH} pathLength={1} />
        <path className="st-loop draw ans-done-tick" d="M34 52l12 12 22-26" pathLength={1} />
      </svg>
      <h2>交上去了</h2>
      <p>{message}</p>
      <div className="ans-facts">
        <span>作答<b className="num">{answered} / {total}</b></span>
        <span>提交时间<b className="num">{formatHms(at).slice(0, 5)}</b></span>
      </div>
      <Link className="btn btn-act btn-lg" to="/">回到作业</Link>
    </div>
  );
}

// ---- 工作区 ----

function AnswerWorkspace({ submission }: { submission: MySubmission }) {
  const navigate = useNavigate();
  const submissionId = submission.id;
  const items = submission.items;
  const [readonlyCode, setReadonlyCode] = useState<ReadonlyCode | null>(() => initialReadonly(submission));
  const readonly = readonlyCode !== null;
  const onReadonly = useCallback((code: ReadonlyCode) => setReadonlyCode((current) => current ?? code), []);
  const { drafts, update, flush, saveState } = useAnswerDraft({ submission, readonly, onReadonly });
  const [current, setCurrent] = useState(0);
  const [flags, setFlags] = useState<Set<string>>(() => readFlags(submissionId));
  const [imageOverrides, setImageOverrides] = useState<Map<string, AnswerImage[]>>(() => new Map());
  const [submitOpen, setSubmitOpen] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [submitted, setSubmitted] = useState<{ result: SubmitResult; at: Date } | null>(null);
  const [leaveOpen, setLeaveOpen] = useState(false);
  const submitMutation = useSubmitMySubmission();
  const fallbackSavedAt = useMemo(() => latestAnsweredAt(items), [items]);

  // 服务端状态后来变成不可写（比如另一台设备交了卷）：跟着切只读。
  useEffect(() => {
    const code = initialReadonly(submission);
    if (code) onReadonly(code);
  }, [submission, onReadonly]);

  const imagesOf = useCallback(
    (item: SubmissionItem): AnswerImage[] => imageOverrides.get(item.questionId) ?? item.answer.images,
    [imageOverrides],
  );
  const answeredAt = (index: number) => {
    const entry = items[index];
    return entry ? isAnswered(drafts.get(entry.questionId), imagesOf(entry)) : false;
  };
  const answeredCount = items.filter((_, index) => answeredAt(index)).length;
  const unanswered = items.map((_, index) => index).filter((index) => !answeredAt(index));

  const onImages = useCallback((questionId: string, images: AnswerResult["images"]) => {
    setImageOverrides((map) => new Map(map).set(questionId, images));
  }, []);

  const [busy, setBusy] = useState<ReadonlySet<string>>(() => new Set());
  const onBusy = useCallback((questionId: string, uploading: boolean) => {
    setBusy((set) => {
      if (set.has(questionId) === uploading) return set;
      const next = new Set(set);
      if (uploading) next.add(questionId);
      else next.delete(questionId);
      return next;
    });
  }, []);

  /** 每题上传失败（还没重试成功、也没移除）的照片张数。 */
  const [failedPhotos, setFailedPhotos] = useState<ReadonlyMap<string, number>>(() => new Map());
  const onFailed = useCallback((questionId: string, count: number) => {
    setFailedPhotos((map) => {
      if ((map.get(questionId) ?? 0) === count) return map;
      const next = new Map(map);
      if (count > 0) next.set(questionId, count);
      else next.delete(questionId);
      return next;
    });
  }, []);
  const failedList = items
    .map((entry, index) => ({ index, count: failedPhotos.get(entry.questionId) ?? 0 }))
    .filter((entry) => entry.count > 0);

  // M6：本机倒计时到点只是「提示 + 先存 + 问服务端」，是否截止以服务端为准（见文件头）。
  const queryClient = useQueryClient();
  const [dueReached, setDueReached] = useState(false);
  const onDue = useCallback(() => {
    setDueReached(true);
    void flush()
      .catch(() => undefined)
      .finally(() => invalidateMySubmission(queryClient, submissionId));
  }, [flush, queryClient, submissionId]);

  const onChange = useCallback((questionId: string, next: LocalDraft) => update(questionId, next), [update]);
  const onBlurField = useCallback(() => {
    void flush().catch(() => undefined);
  }, [flush]);

  function toggleFlag(questionId: string) {
    setFlags((set) => {
      const next = new Set(set);
      if (next.has(questionId)) next.delete(questionId);
      else next.add(questionId);
      writeFlags(submissionId, next);
      return next;
    });
  }

  function go(index: number) {
    setCurrent(Math.max(0, Math.min(items.length - 1, index)));
  }

  async function leave() {
    try {
      await flush();
      navigate("/");
    } catch {
      setLeaveOpen(true);
    }
  }

  async function confirmSubmit() {
    setSubmitError(null);
    if (busy.size > 0) {
      setSubmitError("还有照片正在上传，等传完再交卷");
      return;
    }
    setSubmitting(true);
    try {
      await flush();
    } catch (error) {
      setSubmitting(false);
      const code = readonlyCodeOf(error);
      setSubmitError(code ? READONLY_MESSAGE[code] : "保存失败，请重试");
      return;
    }
    try {
      const result = await submitMutation.mutateAsync(submissionId);
      setSubmitOpen(false);
      setSubmitted({ result, at: new Date() });
    } catch (error) {
      const code = readonlyCodeOf(error);
      if (code) onReadonly(code);
      setSubmitError(code ? READONLY_MESSAGE[code] : error instanceof ApiError && error.status === 0 ? "网络断了，没交上去，请重试" : "没交上去，请重试");
    } finally {
      setSubmitting(false);
    }
  }


  return (
    <div className="app-frame ans-frame" data-hue="sky" data-readonly={readonly ? "true" : "false"}>
      <div className="ambient" aria-hidden="true">
        <i className="orb o1" />
        <i className="orb o2" />
        <i className="orb o3" />
      </div>

      <header className="ans-bar glass">
        <button type="button" className="ans-back" onClick={() => void leave()}>
          <ArrowLeft size={16} aria-hidden="true" />退出作答
        </button>
        <span className="ans-vsep" />
        <b className="ans-title">{submission.title}</b>
        <span className="ans-grow" />
        <span className="ans-prog" data-progress>
          <span>已答 <b className="num">{answeredCount}</b> / {items.length}</span>
          <span className="ans-bar-track" aria-hidden="true">
            <i style={{ transform: `scaleX(${items.length ? answeredCount / items.length : 0})` }} />
          </span>
        </span>
        {readonly ? null : <SaveStatus state={saveState} fallback={fallbackSavedAt} />}
        {submission.dueAt && !submitted && readonlyCode !== "resource_not_writable" && readonlyCode !== "assignment_closed" ? (
          <Countdown dueAt={submission.dueAt} onExpire={onDue} />
        ) : null}
        {readonly || submitted ? null : (
          <button
            type="button"
            className="btn btn-act"
            data-submit-open
            onClick={() => {
              setSubmitError(null);
              setSubmitOpen(true);
            }}
          >
            交卷
          </button>
        )}
      </header>

      <AnswerSheet items={items} current={current} answered={answeredAt} flags={flags} onGo={go} />

      <main className="app-main ans-main">
        {submitted ? (
          <SubmittedView result={submitted.result} answered={answeredCount} total={items.length} at={submitted.at} />
        ) : (
          <div className="ans-stagebox">
            {readonlyCode ? (
              <div className="ans-readonly" role="status" data-readonly-reason={readonlyCode}>
                {READONLY_MESSAGE[readonlyCode]}
                {submission.status === "published" ? (
                  <Link className="ans-link" to={`/assignments/${encodeURIComponent(submissionId)}/result`}>查看结果</Link>
                ) : null}
              </div>
            ) : dueReached ? (
              <div className="ans-readonly" role="status" data-due-notice>
                已到截止时间。是否还能保存、交卷以服务器时间为准，还能交的话请尽快交卷。
              </div>
            ) : null}
            {/* 每题一张卡都挂着、只显示当前这张：换题时拍照区的上传进度 / 失败重试不丢。 */}
            {items.map((entry, index) => (
              <div key={entry.questionId} className="ans-card-slot" hidden={index !== current}>
                <QuestionCard
                  item={entry}
                  index={index}
                  total={items.length}
                  mode={submission.answerMode}
                  draft={drafts.get(entry.questionId) ?? { choiceKeys: [], text: "" }}
                  images={imagesOf(entry)}
                  readonly={readonly}
                  flagged={flags.has(entry.questionId)}
                  submissionId={submissionId}
                  onChange={onChange}
                  onBlurField={onBlurField}
                  onToggleFlag={() => toggleFlag(entry.questionId)}
                  onPrev={() => go(index - 1)}
                  onNext={() => go(index + 1)}
                  onImages={onImages}
                  onReadonly={onReadonly}
                  onBusy={onBusy}
                  onFailed={onFailed}
                />
              </div>
            ))}
            {items.length === 0 ? <EmptyState title="这份作业里没有题目" /> : null}
          </div>
        )}
      </main>

      <Dialog
        open={submitOpen}
        onClose={() => {
          if (!submitting) setSubmitOpen(false);
        }}
        dismissible={!submitting}
        title={unanswered.length ? `还有 ${unanswered.length} 道题没作答` : "全部做完了，交卷吗？"}
        size="sm"
        className="ans-submit-dialog"
        footer={
          <>
            <button type="button" className="btn" data-dialog-cancel disabled={submitting} onClick={() => setSubmitOpen(false)}>
              回去检查
            </button>
            <button type="button" className="btn btn-act" data-dialog-confirm disabled={submitting} onClick={() => void confirmSubmit()}>
              {submitting ? <LoopMark size={16} animated tone="current" /> : null}
              {failedList.length ? "仍然交卷" : "确认交卷"}
            </button>
          </>
        }
      >
        <p className="ans-dialog-text">
          {unanswered.length ? "点下面的题号可以直接跳过去。" : null}
          交卷后就不能再改了。选择题会马上判分，其余的题老师批改完再告诉你。
        </p>
        {unanswered.length ? (
          <div className="ans-leftlist" data-unanswered>
            {unanswered.map((index) => (
              <button
                key={index}
                type="button"
                className="ans-chip"
                data-jump={index}
                onClick={() => {
                  go(index);
                  setSubmitOpen(false);
                }}
              >
                第 {index + 1} 题
              </button>
            ))}
          </div>
        ) : null}
        {failedList.length ? (
          <div className="ans-failed-photos" data-failed-photos>
            <p className="ans-dialog-text">有照片没传上去，交卷后这些照片不会给老师看到。可以回去点「重试」，也可以仍然交卷。</p>
            <div className="ans-leftlist">
              {failedList.map(({ index, count }) => (
                <button
                  key={index}
                  type="button"
                  className="ans-chip"
                  data-failed-jump={index}
                  onClick={() => {
                    go(index);
                    setSubmitOpen(false);
                  }}
                >
                  第 {index + 1} 题有 {count} 张照片没传上去
                </button>
              ))}
            </div>
          </div>
        ) : null}
        {submitError ? <p className="ans-notice" role="alert" data-submit-error>{submitError}</p> : null}
      </Dialog>

      <Dialog
        open={leaveOpen}
        onClose={() => setLeaveOpen(false)}
        title="最后的改动还没保存上"
        size="sm"
        footer={
          <>
            <button type="button" className="btn" data-dialog-cancel onClick={() => navigate("/")}>仍然退出</button>
            <button type="button" className="btn btn-act" data-dialog-confirm onClick={() => { setLeaveOpen(false); void leave(); }}>
              再保存一次
            </button>
          </>
        }
      >
        <p className="ans-dialog-text">可能是网络断了。现在退出，最后几秒写的内容可能会丢。</p>
      </Dialog>
    </div>
  );
}

// ---- 取数与开始作答 ----

export function AnsweringPage() {
  const { submissionId = "" } = useParams();
  const query = useMySubmission(submissionId || null);
  const start = useStartMySubmission();
  const startedRef = useRef<string | null>(null);
  const data = query.data;

  useEffect(() => {
    if (!data || startedRef.current === data.id) return;
    if (data.status !== "assigned" || data.closed || data.pastDue) return;
    startedRef.current = data.id;
    start.mutate(data.id);
  }, [data, start]);

  let body;
  if (query.isPending) {
    body = (
      <div className="ans-loading" role="status">
        <LoopMark size={40} animated />
        <span>正在打开作业</span>
      </div>
    );
  } else if (query.isError || !data) {
    const notFound = query.error instanceof ApiError && query.error.code === "not_found";
    body = (
      <div className="ans-loading">
        <EmptyState
          title={notFound ? "找不到这份作业" : "作业没打开"}
          description={notFound ? "它可能已经被老师撤回了。" : "请检查网络后再试一次。"}
          action={<Link className="btn" to="/">回到作业</Link>}
        />
      </div>
    );
  } else {
    body = <AnswerWorkspace key={data.id} submission={data} />;
  }

  return <StageScope className="ans-scope">{body}</StageScope>;
}
