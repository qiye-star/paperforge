/**
 * `/assignments/:submissionId/result`：单份成绩与逐题回顾（学生端设计稿「成绩与逐题回顾」画板）。
 *
 * - 成绩只有 `published` 才可见：`GET …/result` 非 published 一律 404（`not_found`），此时只显示
 *   「老师正在批改」，页面上不出现任何分数；
 * - 已发布：总分环（每份成绩只揭晓一次，见 `revealOnce.ts`）、做对 / 部分得分 / 还没掌握计数、老师的话、
 *   逐题回顾（筛选 全部 / 还没掌握 / 部分得分；展开看作答、得分、正确答案、解析、评语与要点）；
 * - 无标准答案的题（`answerStatus = missing`，后端投影成 `question.answer = null`）不显示正确答案，
 *   只显示老师的批改；
 * - 设计稿里的「这次考到的知识点」「用时」「比上次高 N 分」接口没有数据，不做。
 */
import { ApiError, useMyMistakes, useMyResult, type Mistake, type MyResult } from "@jianti/api-client";
import { Collapse, EmptyState, LoopMark, MathText, SegmentedControl, SkeletonRows } from "@jianti/ui";
import { ChevronDown, Lightbulb, MessageSquare } from "lucide-react";
import { useMemo, useState } from "react";
import { Link, useParams } from "react-router";

import { buildMistakeRedoBody } from "../practice/practiceModel";
import { useStartPractice } from "../practice/useStartPractice";
import "./learning.css";
import { AnswerView, OptionList, QMark, QuestionStem, TypeTag } from "./QuestionView";
import { answerKeys, countKinds, formatScore, KIND_LABEL, resultKind, type ResultKind } from "./resultKind";
import "./results.css";
import { useRevealOnce } from "./revealOnce";
import { ScoreRing } from "./ScoreRing";

type ResultItem = MyResult["items"][number];
type Filter = "all" | "miss" | "part";

export function ResultPage() {
  const { submissionId = "" } = useParams();
  const result = useMyResult(submissionId || null);

  if (result.isPending) {
    return (
      <div className="sl-page">
        <SkeletonRows rows={5} variant="question" label="正在加载成绩" />
      </div>
    );
  }
  if (result.isError) {
    if (result.error instanceof ApiError && result.error.code === "not_found") return <GradingState />;
    return (
      <div className="sl-page">
        <Crumb />
        <div className="sl-card">
          <EmptyState title="成绩没加载出来" description="网络好像不太稳定，稍后刷新一下。" />
        </div>
      </div>
    );
  }
  return <PublishedResult submissionId={submissionId} result={result.data} />;
}

function Crumb({ title }: { title?: string }) {
  return (
    <p className="sl-eyebrow">
      <Link className="sl-link" to="/results">
        成绩
      </Link>
      {title ? ` · ${title}` : null}
    </p>
  );
}

/** 未发布：只有「老师正在批改」，没有任何分数。 */
function GradingState() {
  return (
    <div className="sl-page" data-result-state="grading">
      <Crumb />
      <section className="sl-card sr-grading" aria-live="polite">
        <LoopMark size={64} animated title="批改中" />
        <h2>老师正在批改</h2>
        <p>老师批改完、发布成绩之后，这里就能看到得分、正确答案和解析。</p>
        <Link className="btn" to="/">
          回到作业
        </Link>
      </section>
    </div>
  );
}

function PublishedResult({ submissionId, result }: { submissionId: string; result: MyResult }) {
  const reveal = useRevealOnce(submissionId ? `result:${submissionId}` : null);
  const mistakes = useMyMistakes(true);
  const redo = useStartPractice();
  const [filter, setFilter] = useState<Filter>("all");
  const [openId, setOpenId] = useState<string | null>(null);

  const items = useMemo(() => [...result.items].sort((a, b) => a.position - b.position), [result.items]);
  const kinds = useMemo(() => new Map(items.map((item) => [item.questionId, resultKind(item.score, item.maxScore)])), [items]);
  const counts = countKinds([...kinds.values()]);

  // 「已放进错题本」：以错题本本身为准（还没掌握的那几道），不是前端自己按得分率猜。
  const openMistakes = useMemo(() => {
    const map = new Map<string, Mistake>();
    for (const mistake of mistakes.data ?? []) if (!mistake.masteredAt) map.set(mistake.questionId, mistake);
    return map;
  }, [mistakes.data]);
  const redoIds = items
    .filter((item) => kinds.get(item.questionId) === "miss" && openMistakes.get(item.questionId)?.practicable)
    .map((item) => item.questionId);

  const total = result.totalScore ?? 0;
  const rate = result.maxScore > 0 ? total / result.maxScore : 0;
  const visible = items.filter((item) => filter === "all" || kinds.get(item.questionId) === filter);

  return (
    <div className="sl-page" data-result-state="published">
      <div className="sl-head">
        <div>
          <Crumb />
          <h1>{result.title}</h1>
        </div>
      </div>

      <div className="sr-top">
        <section className="sl-card sr-scorecard" aria-label="总分">
          <ScoreRing rate={rate} size={196} reveal={reveal} className="sr-big-ring">
            <b className="sr-total" data-total-score>
              {formatScore(result.totalScore)}
            </b>
            <span>满分 {formatScore(result.maxScore)}</span>
          </ScoreRing>
          <div className="sr-split">
            <span className="right">
              <b>{counts.right}</b>做对
            </span>
            <span className="part">
              <b>{counts.part}</b>部分得分
            </span>
            <span className="miss">
              <b>{counts.miss}</b>还没掌握
            </span>
          </div>
        </section>

        <section className="sl-card sr-remark" aria-label="老师的话">
          <h2>
            <MessageSquare size={18} aria-hidden="true" />
            老师的话
          </h2>
          {result.teacherComment.trim() ? (
            <p className="sr-quote">{result.teacherComment}</p>
          ) : (
            <p className="sr-quote empty">老师这次没有写整卷评语，展开下面的题目看逐题批改。</p>
          )}
          <div className="sr-next">
            {redoIds.length > 0 ? (
              <button
                type="button"
                className="btn btn-act"
                disabled={redo.pending}
                onClick={() => redo.start(buildMistakeRedoBody(redoIds), "all")}
              >
                把没掌握的再练一遍
              </button>
            ) : null}
            <Link className="btn btn-ghost" to="/practice">
              去自主练习
            </Link>
          </div>
          {redo.error ? (
            <p className="sl-error" role="alert">
              {redo.error}
            </p>
          ) : null}
        </section>
      </div>

      <section className="sl-section">
        <div className="sl-section-head">
          <h2>
            逐题回顾<small>点开看答案和解析</small>
          </h2>
          <SegmentedControl<Filter>
            id="result-filter"
            ariaLabel="筛选题目"
            value={filter}
            onChange={setFilter}
            options={[
              { value: "all", label: "全部", count: items.length },
              { value: "miss", label: "还没掌握", count: counts.miss },
              { value: "part", label: "部分得分", count: counts.part },
            ]}
          />
        </div>
        {visible.length === 0 ? (
          <div className="sl-card">
            <EmptyState title={filter === "miss" ? "没有还没掌握的题" : "没有部分得分的题"} />
          </div>
        ) : (
          <div className="sl-card sr-qlist">
            {visible.map((item) => (
              <ReviewRow
                key={item.questionId}
                item={item}
                kind={kinds.get(item.questionId) ?? "miss"}
                open={openId === item.questionId}
                onToggle={() => setOpenId((current) => (current === item.questionId ? null : item.questionId))}
                mistake={openMistakes.get(item.questionId)}
                redoPending={redo.pendingKey === item.questionId}
                onRedo={() => redo.start(buildMistakeRedoBody([item.questionId]), item.questionId)}
              />
            ))}
          </div>
        )}
      </section>
    </div>
  );
}

function ReviewRow({
  item,
  kind,
  open,
  onToggle,
  mistake,
  redoPending,
  onRedo,
}: {
  item: ResultItem;
  kind: ResultKind;
  open: boolean;
  onToggle: () => void;
  mistake: Mistake | undefined;
  redoPending: boolean;
  onRedo: () => void;
}) {
  const question = item.question;
  const hasStandard = question.answer !== null && question.answer.trim() !== "";
  const answerAssets = question.assets.filter((asset) => asset.role === "answer");
  const detailId = `result-q-${item.questionId}`;
  return (
    <div className={open ? "sr-qrow open" : "sr-qrow"} data-question-row={item.questionId} data-kind={kind}>
      <button type="button" className="sr-qsum" aria-expanded={open} aria-controls={detailId} onClick={onToggle}>
        <QMark number={question.number} kind={kind} />
        <TypeTag type={question.type} />
        <span className="sr-qstem">
          <MathText text={question.stem} />
        </span>
        <span className="sr-pts" aria-label={`${KIND_LABEL[kind]}，得分 ${formatScore(item.score)}，满分 ${formatScore(item.maxScore)}`}>
          {formatScore(item.score)}
          <small> / {formatScore(item.maxScore)}</small>
        </span>
        <ChevronDown className="sr-chev" size={16} aria-hidden="true" />
      </button>
      <Collapse open={open} id={detailId}>
        <div className="sr-qdetail">
          <QuestionStem question={question} />
          <OptionList
            question={question}
            mine={item.answer.choiceKeys ?? []}
            correct={hasStandard ? answerKeys(question.answer, question.type) : []}
          />
          <div className="sl-cmp">
            <div className={`mine ${kind}`}>
              <small>我的答案 · 得分 {formatScore(item.score)} / {formatScore(item.maxScore)}</small>
              <AnswerView choiceKeys={item.answer.choiceKeys} text={item.answer.text} images={item.answer.images} />
            </div>
            {hasStandard ? (
              <div className="std" data-standard-answer>
                <small>正确答案</small>
                <p>
                  <MathText text={question.answer as string} />
                </p>
                {answerAssets.length > 0 ? (
                  <div className="sl-images">
                    {answerAssets.map((asset) => (
                      <img key={asset.url} src={asset.url} alt="" loading="lazy" />
                    ))}
                  </div>
                ) : null}
              </div>
            ) : (
              <div className="std none" data-no-standard-answer>
                <small>正确答案</small>
                <p>这道题没有标准答案，以老师的批改为准。</p>
              </div>
            )}
          </div>

          {item.keyPoints && item.keyPoints.length > 0 ? (
            <ul className="sr-points" aria-label="得分要点">
              {item.keyPoints.map((point, index) => (
                <li key={`${index}-${point.point}`} className={point.earned ? "ok" : "no"}>
                  <span className="sr-point-mark" aria-hidden="true" />
                  <span>{point.point}</span>
                  <small>{point.earned ? "拿到了" : "没拿到"}</small>
                </li>
              ))}
            </ul>
          ) : null}

          {item.comment && item.comment.trim() ? (
            <div className="sr-comment" data-question-comment>
              <MessageSquare size={16} aria-hidden="true" />
              <p>
                <b>老师评语</b>
                {item.comment}
              </p>
            </div>
          ) : null}

          {question.analysis && question.analysis.trim() ? (
            <div className="sl-explain" data-analysis>
              <Lightbulb size={18} aria-hidden="true" />
              <p>
                <b>解析</b>
                <MathText text={question.analysis} />
              </p>
            </div>
          ) : null}

          {mistake ? (
            <div className="sr-dfoot">
              <span className="tag sl-miss">已放进错题本</span>
              {mistake.practicable ? (
                <button type="button" className="sl-link" disabled={redoPending} onClick={onRedo}>
                  去重做
                </button>
              ) : (
                <Link className="sl-link" to="/mistakes">
                  去错题本看看
                </Link>
              )}
            </div>
          ) : null}
        </div>
      </Collapse>
    </div>
  );
}
