/**
 * `/mistakes`：错题本。像一本真正的错题本——一条一条整齐的错题是主体，左侧序号、右侧操作，侧栏放进度与筛选。
 *
 * - 一次取全部（`includeMastered=true`），前端按 `masteredAt` 分成「待巩固 / 已掌握」两组，两个计数都是真的；
 * - 主列：Tab（待巩固 / 已掌握）+ 排序（最近做错 / 错得最多）+ 一列 `MistakeEntry`；
 * - 侧栏（桌面吸顶，窄屏排在列表上方）：掌握进度、按题型 / 来源筛选、错题怎么进本怎么毕业；
 * - 「重做」→ 只以这一道发起 `by_mistake` 练习（`practicable = false` 时不显示）；「标记已掌握」；「移除」先确认。
 * - 接口没有学科 / 知识点 / 「上次卡在」，不做。
 */
import { useMarkMistakeMastered, useMyMistakes, useRemoveMyMistake, type Mistake } from "@jianti/api-client";
import { typeLabels } from "@jianti/domain";
import { ConfirmDialog, EmptyState, SegmentedControl, SkeletonRows, useToast } from "@jianti/ui";
import { RotateCcw } from "lucide-react";
import { useMemo, useState } from "react";

import { buildMistakeRedoBody } from "../practice/practiceModel";
import { useStartPractice } from "../practice/useStartPractice";
import "../results/learning.css";
import { SOURCE_LABEL } from "./labels";
import { MistakeEntry } from "./MistakeEntry";
import {
  applyFilter,
  isFiltering,
  masteredRate,
  NO_FILTER,
  sortMistakes,
  sourceCounts,
  typeCounts,
  type MistakeFilter,
  type MistakeSort,
} from "./mistakeModel";
import "./mistakes.css";

type Tab = "open" | "mastered";

export function MistakesPage() {
  const query = useMyMistakes(true);
  const remove = useRemoveMyMistake();
  const master = useMarkMistakeMastered();
  const redo = useStartPractice();
  const toast = useToast();
  const [tab, setTab] = useState<Tab>("open");
  const [sort, setSort] = useState<MistakeSort>("recent");
  const [filter, setFilter] = useState<MistakeFilter>(NO_FILTER);
  const [removing, setRemoving] = useState<Mistake | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  const { open, mastered } = useMemo(() => {
    const all = query.data ?? [];
    return { open: all.filter((item) => !item.masteredAt), mastered: all.filter((item) => Boolean(item.masteredAt)) };
  }, [query.data]);
  const inTab = tab === "open" ? open : mastered;
  const shown = useMemo(() => sortMistakes(applyFilter(inTab, filter), sort), [inTab, filter, sort]);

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

  const total = open.length + mastered.length;
  const practicableOpen = open.filter((item) => item.practicable).map((item) => item.questionId);
  const types = typeCounts(inTab, filter.source);
  const sources = sourceCounts(inTab, filter.type);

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
    <div className="sl-page sm-page" data-page="mistakes">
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

      <div className="sm-layout">
        <section className="sm-main" aria-label="错题列表">
          <div className="sm-toolbar">
            <SegmentedControl<Tab>
              id="mistake-tab"
              ariaLabel="按掌握程度"
              value={tab}
              onChange={(next) => {
                setTab(next);
                setFilter(NO_FILTER);
              }}
              options={[
                { value: "open", label: "待巩固", count: open.length },
                { value: "mastered", label: "已掌握", count: mastered.length },
              ]}
            />
            <SegmentedControl<MistakeSort>
              id="mistake-sort"
              ariaLabel="排序"
              value={sort}
              onChange={setSort}
              options={[
                { value: "recent", label: "最近做错" },
                { value: "count", label: "错得最多" },
              ]}
            />
          </div>
          {actionError ? (
            <p className="sl-error" role="alert">
              {actionError}
            </p>
          ) : null}

          {inTab.length === 0 ? (
            <div className="sl-card">
              {tab === "open" ? (
                <EmptyState
                  title={total === 0 ? "错题本是空的" : "待巩固的错题都清完了"}
                  description={
                    total === 0
                      ? "作业里得分不到六成的题会自动放进来，练习做错的也会。"
                      : "太棒了！之后做错的题还会自动放进来。"
                  }
                />
              ) : (
                <EmptyState title="还没有掌握的错题" description="一道错题连续做对 2 次，就会移到这里。" />
              )}
            </div>
          ) : shown.length === 0 ? (
            <div className="sl-card">
              <EmptyState
                title="没有符合条件的错题"
                description="换个题型或来源看看。"
                action={
                  <button type="button" className="btn" data-clear-filter onClick={() => setFilter(NO_FILTER)}>
                    清除筛选
                  </button>
                }
              />
            </div>
          ) : (
            <ol className="sm-list">
              {shown.map((item, position) => (
                <li key={item.questionId}>
                  <MistakeEntry
                    item={item}
                    index={position + 1}
                    redoPending={redo.pendingKey === item.questionId}
                    masterPending={master.isPending && master.variables === item.questionId}
                    onRedo={() => redo.start(buildMistakeRedoBody([item.questionId]), item.questionId)}
                    onMaster={() => markMastered(item)}
                    onRemove={() => {
                      remove.reset();
                      setRemoving(item);
                    }}
                  />
                </li>
              ))}
            </ol>
          )}
        </section>

        <aside className="sm-side" aria-label="错题概览与筛选">
          <section className="sl-card sm-panel" aria-label="掌握进度" data-progress>
            <h2>掌握进度</h2>
            <p className="sm-progress-num">
              <b>{mastered.length}</b>
              <span> / {total} 道</span>
            </p>
            <div className="sm-progress" role="img" aria-label={`已掌握 ${mastered.length} 道，共 ${total} 道`}>
              <i style={{ width: `${Math.round(masteredRate(mastered.length, total) * 100)}%` }} />
            </div>
            <p className="sm-hint">一道错题连续做对 2 次，就会移到「已掌握」。</p>
          </section>

          {inTab.length > 0 ? (
            <section className="sl-card sm-panel" aria-label="筛选" data-filters>
              <div className="sm-panel-head">
                <h2>筛选</h2>
                {isFiltering(filter) ? (
                  <button type="button" className="sl-link" data-clear-filter onClick={() => setFilter(NO_FILTER)}>
                    清除
                  </button>
                ) : null}
              </div>
              <div className="sm-group" role="group" aria-label="按题型">
                <small>题型</small>
                <FilterRow label="全部" count={applyFilter(inTab, { type: null, source: filter.source }).length} on={filter.type === null} onClick={() => setFilter({ ...filter, type: null })} />
                {types.map(({ type, count }) => (
                  <FilterRow
                    key={type}
                    label={typeLabels[type]}
                    count={count}
                    on={filter.type === type}
                    onClick={() => setFilter({ ...filter, type: filter.type === type ? null : type })}
                  />
                ))}
              </div>
              <div className="sm-group" role="group" aria-label="按来源">
                <small>来源</small>
                {(["assignment", "practice"] as const).map((source) => (
                  <FilterRow
                    key={source}
                    label={SOURCE_LABEL[source]}
                    count={sources[source]}
                    on={filter.source === source}
                    disabled={sources[source] === 0 && filter.source !== source}
                    onClick={() => setFilter({ ...filter, source: filter.source === source ? null : source })}
                  />
                ))}
              </div>
            </section>
          ) : null}
        </aside>
      </div>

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

function FilterRow({
  label,
  count,
  on,
  disabled = false,
  onClick,
}: {
  label: string;
  count: number;
  on: boolean;
  disabled?: boolean;
  onClick: () => void;
}) {
  return (
    <button type="button" className={on ? "sm-filter on" : "sm-filter"} aria-pressed={on} disabled={disabled} onClick={onClick}>
      <span>{label}</span>
      <b>{count}</b>
    </button>
  );
}
