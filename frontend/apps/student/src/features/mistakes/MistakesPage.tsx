/**
 * `/mistakes`：错题本（学生端设计稿「错题本」画板）。
 *
 * - 一次取全部（`includeMastered=true`），前端按 `masteredAt` 分成「待巩固 / 已掌握」两组，两个计数都是真的；
 * - 每张卡：题型、来源（作业 / 练习）、错几次、最近一次；「重做」→ 只以这一道发起 `by_mistake` 练习
 *   （`practicable = false` 时不显示——那道题不在练习可见集合里）；「标记已掌握」；「移除」先确认；
 * - 上方「今天先复习」：未掌握的前 5 道叠放成一叠，「先看下一道」整叠挪一位（只动 transform / opacity）；
 * - 设计稿里的学科方块、知识点标签、「上次卡在」、掌握进度点（连续做对几次）接口都没有，不做。
 */
import {
  useMarkMistakeMastered,
  useMyMistakes,
  useRemoveMyMistake,
  type Mistake,
} from "@jianti/api-client";
import { Collapse, ConfirmDialog, EmptyState, MathText, SegmentedControl, SkeletonRows, useToast } from "@jianti/ui";
import { Check, Lightbulb, RotateCcw, X } from "lucide-react";
import { useMemo, useState } from "react";

import { buildMistakeRedoBody } from "../practice/practiceModel";
import { useStartPractice } from "../practice/useStartPractice";
import "../results/learning.css";
import { TypeTag } from "../results/QuestionView";
import { formatDay } from "../results/resultKind";
import { SOURCE_LABEL } from "./labels";
import "./mistakes.css";
import { ReviewStack } from "./ReviewStack";

type Tab = "open" | "mastered";

export function MistakesPage() {
  const query = useMyMistakes(true);
  const remove = useRemoveMyMistake();
  const master = useMarkMistakeMastered();
  const redo = useStartPractice();
  const toast = useToast();
  const [tab, setTab] = useState<Tab>("open");
  const [removing, setRemoving] = useState<Mistake | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  const { open, mastered } = useMemo(() => {
    const all = query.data ?? [];
    return { open: all.filter((item) => !item.masteredAt), mastered: all.filter((item) => Boolean(item.masteredAt)) };
  }, [query.data]);

  if (query.isPending) {
    return (
      <div className="sl-page">
        <SkeletonRows rows={4} variant="question" label="正在加载错题本" />
      </div>
    );
  }
  if (query.isError) {
    return (
      <div className="sl-page">
        <EmptyState title="错题本没加载出来" description="网络好像不太稳定，稍后刷新一下。" />
      </div>
    );
  }

  const practicableOpen = open.filter((item) => item.practicable).map((item) => item.questionId);
  const shown = tab === "open" ? open : mastered;

  function markMastered(item: Mistake) {
    setActionError(null);
    master.mutate(item.questionId, {
      onSuccess: () => toast({ kind: "done", text: "已标记为掌握" }),
      onError: () => setActionError("没标记成功，稍后再试一次。"),
    });
  }

  function confirmRemove() {
    if (!removing) return;
    const target = removing;
    remove.mutate(target.questionId, {
      onSuccess: () => {
        setRemoving(null);
        toast({ kind: "done", text: "已从错题本移出" });
      },
    });
  }

  return (
    <div className="sl-page" data-page="mistakes">
      <div className="sl-head">
        <div>
          <h1>错题本</h1>
          <p className="sl-sum">
            <span className="sl-pip miss">
              <b>{open.length}</b> 道待巩固
            </span>
            <span className="sl-pip right">
              已经掌握 <b>{mastered.length}</b> 道
            </span>
          </p>
        </div>
        {practicableOpen.length > 0 ? (
          <button
            type="button"
            className="btn btn-act sm-lg"
            disabled={redo.pending}
            data-redo-all
            onClick={() => redo.start(buildMistakeRedoBody(practicableOpen), "all")}
          >
            <RotateCcw size={16} aria-hidden="true" />
            重做待巩固的题
          </button>
        ) : null}
      </div>
      {redo.error ? (
        <p className="sl-error" role="alert">
          {redo.error}
        </p>
      ) : null}

      {open.length > 0 ? (
        <ReviewStack
          items={open.slice(0, 5)}
          redoPendingKey={redo.pendingKey}
          onRedo={(item) => redo.start(buildMistakeRedoBody([item.questionId]), item.questionId)}
        />
      ) : null}

      <section className="sl-section">
        <div className="sl-section-head">
          <SegmentedControl<Tab>
            id="mistake-tab"
            ariaLabel="按掌握程度"
            value={tab}
            onChange={setTab}
            options={[
              { value: "open", label: "待巩固", count: open.length },
              { value: "mastered", label: "已掌握", count: mastered.length },
            ]}
          />
        </div>
        {actionError ? (
          <p className="sl-error" role="alert">
            {actionError}
          </p>
        ) : null}
        {shown.length === 0 ? (
          <div className="sl-card">
            {tab === "open" ? (
              <EmptyState title="错题本是空的" description="作业里得分不到六成的题会自动放进来，练习做错的也会。" />
            ) : (
              <EmptyState title="还没有掌握的错题" description="一道错题连续做对 2 次，就会移到这里。" />
            )}
          </div>
        ) : (
          <div className="sm-grid">
            {shown.map((item) => (
              <MistakeCard
                key={item.questionId}
                item={item}
                redoPending={redo.pendingKey === item.questionId}
                masterPending={master.isPending && master.variables === item.questionId}
                onRedo={() => redo.start(buildMistakeRedoBody([item.questionId]), item.questionId)}
                onMaster={() => markMastered(item)}
                onRemove={() => {
                  remove.reset();
                  setRemoving(item);
                }}
              />
            ))}
          </div>
        )}
      </section>

      <ConfirmDialog
        open={removing !== null}
        title="从错题本移出这道题？"
        message={"移出后就不会再出现在错题本和错题重做里。\n以后再做错，会重新放进来、从 1 次算起。"}
        confirmLabel="移出"
        pending={remove.isPending}
        error={remove.isError ? "没移出成功，稍后再试一次。" : null}
        onConfirm={confirmRemove}
        onCancel={() => setRemoving(null)}
      />
    </div>
  );
}

function MistakeCard({
  item,
  redoPending,
  masterPending,
  onRedo,
  onMaster,
  onRemove,
}: {
  item: Mistake;
  redoPending: boolean;
  masterPending: boolean;
  onRedo: () => void;
  onMaster: () => void;
  onRemove: () => void;
}) {
  const [showAnswer, setShowAnswer] = useState(false);
  const question = item.question;
  const isMastered = Boolean(item.masteredAt);
  const detailId = `mistake-answer-${item.questionId}`;
  return (
    <article className="sl-card sm-card" data-mistake={item.questionId}>
      <div className="sm-meta">
        <TypeTag type={question.type} />
        <span className="tag sl-sky">{SOURCE_LABEL[item.source]}</span>
      </div>
      <p className="sm-stem">
        <MathText text={question.stem} />
      </p>
      <button type="button" className="sl-link sm-toggle" aria-expanded={showAnswer} aria-controls={detailId} onClick={() => setShowAnswer((value) => !value)}>
        {showAnswer ? "收起答案" : "看答案和解析"}
      </button>
      <Collapse open={showAnswer} id={detailId}>
        <div className="sm-answer">
          {question.options.length > 0 ? (
            <ul className="sm-options">
              {question.options.map((option) => (
                <li key={option.key}>
                  <b>{option.key}.</b> <MathText text={option.content} />
                </li>
              ))}
            </ul>
          ) : null}
          <p>
            <small>正确答案</small>
            {question.answer ? <MathText text={question.answer} /> : <span className="sl-muted">这道题没有标准答案</span>}
          </p>
          {question.analysis ? (
            <div className="sl-explain">
              <Lightbulb size={18} aria-hidden="true" />
              <p>
                <b>解析</b>
                <MathText text={question.analysis} />
              </p>
            </div>
          ) : null}
        </div>
      </Collapse>
      <div className="sm-foot">
        {isMastered ? (
          <span className="sm-done" data-mastered-at>
            <Check size={14} aria-hidden="true" />
            {formatDay(item.masteredAt)} 掌握
          </span>
        ) : null}
        <span>
          错 {item.wrongCount} 次 · 最近一次 {formatDay(item.lastWrongAt)}
        </span>
        <span className="sm-grow" />
        {!isMastered && item.practicable ? (
          <button type="button" className="btn btn-sm btn-act" disabled={redoPending} data-redo onClick={onRedo}>
            重做
          </button>
        ) : null}
        {!isMastered ? (
          <button type="button" className="btn btn-sm" disabled={masterPending} data-master onClick={onMaster}>
            标记已掌握
          </button>
        ) : null}
        <button type="button" className="sm-icon-btn" aria-label="从错题本移出" title="从错题本移出" data-remove onClick={onRemove}>
          <X size={16} aria-hidden="true" />
        </button>
      </div>
    </article>
  );
}
