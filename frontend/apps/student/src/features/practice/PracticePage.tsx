/**
 * `/practice`：自主练习设置 + 历史（学生端设计稿「自主练习」画板的设置页）。
 *
 * 三种方式：按知识点（选标签）/ 错题重做（错题本里能练的题）/ 随机（可选学科、学段）；题量 5 / 10 / 20 / 30；
 * 右侧「这次练习」摘要 + 开始。创建成功跳 `/practice/:sessionId`；`practice_no_questions` 等按 `error.code`
 * 给可读提示。设计稿里的知识点掌握度与「大约用时」接口没有数据，不做。
 *
 * 历史列表的已知缺口（docs/plan/13 Task 18「Phase B 开工须知」、执行账本 T8 延后项）：`PracticeSummaryOut`
 * 分不出「交过一轮、等你确认」与「从没交过」——两者都是 `finishedAt = null`、`score = null`，列表里也没有
 * `answers`/`results` 可以做启发式。**临时方案**：列表里两者一律标「没做完」，点进去由会话页按
 * `results` 是否为空区分（那里有完整的 `PracticeSessionOut`）。等后端给摘要补一个状态字段再在这里区分。
 */
import { usePracticeOptions, useMyPractice, type PracticeSummary } from "@jianti/api-client";
import { EmptyState, SegmentedControl, Select, SkeletonRows } from "@jianti/ui";
import { BookMarked, Check, Shuffle, Target } from "lucide-react";
import { useState, type ReactNode } from "react";
import { Link } from "react-router";

import "../results/learning.css";
import { formatDay, formatScore } from "../results/resultKind";
import { ScoreRing } from "../results/ScoreRing";
import "./practice.css";
import {
  buildCreateBody,
  MODE_LABEL,
  PRACTICE_COUNTS,
  PRACTICE_DEFAULT,
  STAGE_LABEL,
  type PracticeMode,
  type PracticeStage,
} from "./practiceModel";
import { useStartPractice } from "./useStartPractice";

const MODE_DESC: Record<PracticeMode, string> = {
  by_tag: "挑你还不太熟的知识点，从学校题库里出题",
  by_mistake: "只出错题本里的题，连续做对 2 次就掌握",
  random: "按学科和学段随机出题，换换脑子",
};

const MODE_ICON: Record<PracticeMode, ReactNode> = {
  by_tag: <Target size={22} aria-hidden="true" />,
  by_mistake: <BookMarked size={22} aria-hidden="true" />,
  random: <Shuffle size={22} aria-hidden="true" />,
};

const ANY = "__any__";

export function PracticePage() {
  const options = usePracticeOptions();
  const history = useMyPractice();
  const starter = useStartPractice();
  const [mode, setMode] = useState<PracticeMode>("by_tag");
  const [tags, setTags] = useState<string[]>([]);
  const [subject, setSubject] = useState<string | null>(null);
  const [stage, setStage] = useState<PracticeStage | null>(null);
  const [count, setCount] = useState<number>(PRACTICE_DEFAULT);

  const opts = options.data;
  const mistakeCount = opts?.mistakeCount ?? 0;

  function pickMode(next: PracticeMode) {
    setMode(next);
    starter.clearError();
  }

  function toggleTag(name: string) {
    starter.clearError();
    setTags((current) => (current.includes(name) ? current.filter((tag) => tag !== name) : [...current, name]));
  }

  const blocked =
    !opts ||
    (mode === "by_tag" && tags.length === 0) ||
    (mode === "by_mistake" && mistakeCount === 0);
  const blockedHint =
    mode === "by_tag" && tags.length === 0
      ? "先选至少一个知识点"
      : mode === "by_mistake" && mistakeCount === 0
        ? "错题本里暂时没有能重做的题"
        : null;

  const scopeSummary =
    mode === "by_tag"
      ? tags.length > 0
        ? tags.join("、")
        : "还没选"
      : mode === "by_mistake"
        ? `错题本里能练的 ${mistakeCount} 道`
        : [subject ?? "全部学科", stage ? STAGE_LABEL[stage] : "全部学段"].join(" · ");

  return (
    <div className="sl-page" data-page="practice">
      <div className="sl-head">
        <div>
          <h1>自主练习</h1>
          <p className="sl-sum">
            <span>练习不计入成绩</span>
            <span>做错的题照样进错题本</span>
          </p>
        </div>
      </div>

      {options.isPending ? (
        <SkeletonRows rows={3} variant="doc" label="正在加载练习选项" />
      ) : options.isError || !opts ? (
        <div className="sl-card">
          <EmptyState title="练习选项没加载出来" description="网络好像不太稳定，稍后刷新一下。" />
        </div>
      ) : (
        <div className="sp-setup">
          <div className="sp-blocks">
            <section className="sl-card sp-block" aria-label="练习方式">
              <h2>怎么练</h2>
              <div className="sp-modes" role="group" aria-label="练习方式">
                {(Object.keys(MODE_LABEL) as PracticeMode[]).map((key) => (
                  <button
                    key={key}
                    type="button"
                    className="sp-mode"
                    aria-pressed={mode === key}
                    data-mode={key}
                    onClick={() => pickMode(key)}
                  >
                    <span className="sp-mode-ic">{MODE_ICON[key]}</span>
                    <b>{MODE_LABEL[key]}</b>
                    <span>{MODE_DESC[key]}</span>
                    {key === "by_mistake" ? <small className="sp-mode-count">能练 {mistakeCount} 道</small> : null}
                    {mode === key ? (
                      <span className="sp-mode-ck" aria-hidden="true">
                        <Check size={14} />
                      </span>
                    ) : null}
                  </button>
                ))}
              </div>
            </section>

            {mode === "by_tag" ? (
              <section className="sl-card sp-block" aria-label="知识点">
                <h2>
                  练哪些知识点<small>可以多选，括号里是能出的题数</small>
                </h2>
                {opts.tags.length === 0 ? (
                  <p className="sl-muted">学校题库里还没有带知识点的题，先试试随机练习。</p>
                ) : (
                  <div className="sp-chips">
                    {opts.tags.map((tag) => (
                      <button
                        key={tag.name}
                        type="button"
                        className="sp-chip"
                        aria-pressed={tags.includes(tag.name)}
                        data-tag={tag.name}
                        onClick={() => toggleTag(tag.name)}
                      >
                        {tag.name}
                        <span className="n">{tag.count}</span>
                      </button>
                    ))}
                  </div>
                )}
              </section>
            ) : null}

            {mode === "by_mistake" ? (
              <section className="sl-card sp-block" aria-label="错题范围">
                <h2>从错题本里出题</h2>
                <p className="sl-muted">
                  {mistakeCount > 0
                    ? `错题本里有 ${mistakeCount} 道题能重做，按下面的题量随机抽。`
                    : "错题本里暂时没有能重做的题（解答题和没有标准答案的题不进练习）。"}
                </p>
              </section>
            ) : null}

            {mode === "random" ? (
              <section className="sl-card sp-block" aria-label="随机范围">
                <h2>
                  范围<small>不选就是全部</small>
                </h2>
                <div className="sp-selects">
                  <label className="sp-field">
                    <span>学科</span>
                    <Select<string>
                      ariaLabel="学科"
                      value={subject ?? ANY}
                      onChange={(value) => setSubject(value === ANY ? null : value)}
                      options={[{ value: ANY, label: "全部学科" }, ...opts.subjects.map((name) => ({ value: name, label: name }))]}
                    />
                  </label>
                  <label className="sp-field">
                    <span>学段</span>
                    <Select<string>
                      ariaLabel="学段"
                      value={stage ?? ANY}
                      onChange={(value) => setStage(value === ANY ? null : (value as PracticeStage))}
                      options={[
                        { value: ANY, label: "全部学段" },
                        ...opts.stages.map((key) => ({ value: key, label: STAGE_LABEL[key] })),
                      ]}
                    />
                  </label>
                </div>
              </section>
            ) : null}

            <section className="sl-card sp-block" aria-label="题量">
              <h2>做几道</h2>
              <SegmentedControl<string>
                id="practice-count"
                ariaLabel="题量"
                role="radiogroup"
                value={String(count)}
                onChange={(value) => setCount(Number(value))}
                options={PRACTICE_COUNTS.map((n) => ({ value: String(n), label: `${n} 道` }))}
              />
            </section>
          </div>

          <aside className="sl-card sp-summary" aria-label="这次练习">
            <h2>这次练习</h2>
            <dl>
              <div>
                <dt>方式</dt>
                <dd>{MODE_LABEL[mode]}</dd>
              </div>
              <div>
                <dt>范围</dt>
                <dd data-summary-scope>{scopeSummary}</dd>
              </div>
              <div>
                <dt>题量</dt>
                <dd>最多 {count} 道</dd>
              </div>
            </dl>
            <p className="sp-note">题目来自学校题库，只出有标准答案的选择题和填空题。交卷后逐题告诉你对不对，附答案和解析。</p>
            <button
              type="button"
              className="btn btn-act sp-start"
              disabled={blocked || starter.pending}
              data-start-practice
              onClick={() => starter.start(buildCreateBody({ mode, tags, subject, stage, count }))}
            >
              {starter.pending ? "正在出题…" : "开始练习"}
            </button>
            {blockedHint ? <p className="sl-muted sp-hint">{blockedHint}</p> : null}
            {starter.error ? (
              <p className="sl-error" role="alert" data-practice-error>
                {starter.error}
              </p>
            ) : null}
          </aside>
        </div>
      )}

      <section className="sl-section">
        <div className="sl-section-head">
          <h2>练过的</h2>
        </div>
        <PracticeHistory items={history.data} pending={history.isPending} failed={history.isError} />
      </section>
    </div>
  );
}

function PracticeHistory({ items, pending, failed }: { items: PracticeSummary[] | undefined; pending: boolean; failed: boolean }) {
  if (pending) return <SkeletonRows rows={2} variant="doc" label="正在加载练习记录" />;
  if (failed || !items) return <p className="sl-muted">练习记录没加载出来。</p>;
  if (items.length === 0) {
    return (
      <div className="sl-card">
        <EmptyState title="还没练过" description="选好方式和题量，开始第一组练习吧。" />
      </div>
    );
  }
  const sorted = [...items].sort((a, b) => b.startedAt.localeCompare(a.startedAt));
  return (
    <ul className="sl-card sp-history">
      {sorted.map((item) => {
        const finished = Boolean(item.finishedAt);
        return (
          <li key={item.id} data-practice-row={item.id} data-finished={finished ? "true" : "false"}>
            {finished ? (
              <ScoreRing rate={(item.score ?? 0) / 100} size={44} stroke={12}>
                <b className="sp-mini">{formatScore(item.score)}</b>
              </ScoreRing>
            ) : (
              <span className="sp-unfinished" aria-hidden="true" />
            )}
            <div className="sp-history-main">
              <b>{MODE_LABEL[item.mode]}</b>
              <small>
                {formatDay(item.startedAt)} · {item.questionCount} 道
                {finished ? ` · 得分 ${formatScore(item.score)}` : ""}
              </small>
            </div>
            {/* 临时方案：「等你确认」与「从没交过」后端摘要分不出，统一标「没做完」（见文件头）。 */}
            {finished ? null : <span className="tag sl-sky">没做完</span>}
            <Link className="btn btn-sm" to={`/practice/${encodeURIComponent(item.id)}`}>
              {finished ? "看结果" : "接着做"}
            </Link>
          </li>
        );
      })}
    </ul>
  );
}
