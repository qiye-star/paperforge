/** 「来源追溯」时间线与「被引用」清单（运营的两个题目详情面板共用；服务端给什么显示什么，学校名对运营可见）。 */
import type { QuestionTrace, TraceReferences } from "@jianti/api-client";
import { Stepper } from "@jianti/ui";

import { referenceSummary, traceSteps, type ReferenceList } from "./traceModel";

export function TraceSection({ trace }: { trace: Pick<QuestionTrace, "steps"> }) {
  const steps = traceSteps(trace);
  return (
    <section aria-label="来源追溯" className="trace-section" data-trace-section>
      <h3>来源追溯</h3>
      {steps.length === 0 ? <p className="muted">暂无追溯信息。</p> : <Stepper steps={steps} aria-label="来源追溯" />}
    </section>
  );
}

function RefGroup({ label, list, total, unit, noun }: { label: string; list: ReferenceList; total: number; unit: string; noun: string }) {
  return (
    <div className="trace-ref-group" data-ref-group={noun}>
      <h4>
        {label}
        <span>
          共 {total} {unit}
        </span>
      </h4>
      {list.rows.length === 0 ? (
        <p className="muted">没有{label}。</p>
      ) : (
        <ul>
          {list.rows.map((row) => (
            <li key={row.key}>
              <b>{row.title}</b>
              {row.meta ? <small>{row.meta}</small> : null}
            </li>
          ))}
        </ul>
      )}
      {list.more > 0 ? <p className="trace-ref-more" data-ref-more={noun}>另有 {list.more} {unit}未列出。</p> : null}
    </div>
  );
}

export function ReferencesSection({ references }: { references: TraceReferences }) {
  const summary = referenceSummary(references);
  return (
    <section aria-label="被引用" className="trace-section" data-references-section>
      <h3>被引用</h3>
      {summary.empty ? (
        <p className="muted">还没有试卷或作业引用这道题。</p>
      ) : (
        <>
          <RefGroup label="试卷" list={summary.papers} total={summary.totalPapers} unit="份" noun="papers" />
          <RefGroup label="作业" list={summary.assignments} total={summary.totalAssignments} unit="个" noun="assignments" />
        </>
      )}
    </section>
  );
}
