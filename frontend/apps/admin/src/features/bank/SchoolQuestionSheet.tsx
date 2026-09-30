/**
 * 校本题详情侧拉面板：题干、选项、答案、解析、题图（GET /school/questions/{id}）。
 * 「来源」用共享的 `Stepper` 画溯源链（上传 → 入库 → 共享 → 被引用；校管视角没有学校名），「引用」列出本校试卷 / 作业。
 * 面板底部可以只下架这一道题（与列表批量下架走同一条确认流程，由页面接管）。
 */
import { ArrowDownToLine } from "lucide-react";

import { typeLabels } from "@jianti/domain";
import { useSchoolQuestion, type SchoolQuestionDetail } from "@jianti/api-client";
import { EmptyState, MathText, Sheet, SkeletonRows, Stepper, hueClass, questionTypeHue } from "@jianti/ui";

import { SchoolLoadError } from "../shared/SchoolLoadError";
import { sharedTimeText } from "./bankModel";
import { referenceOverflow, traceToSteps } from "./schoolTraceModel";

interface SchoolQuestionSheetProps {
  questionId: string | null;
  onClose: () => void;
  onTakedown: (questionId: string) => void;
  takedownDisabled?: boolean;
}

function typeLabel(type: string): string {
  return (typeLabels as Record<string, string>)[type] ?? type;
}

function DetailBody({ question }: { question: SchoolQuestionDetail }) {
  const images = (question.assets ?? []).filter((asset) => Boolean(asset.imageUrl));
  return (
    <div className="school-bank-detail" data-question-detail={question.id}>
      <div className="school-bank-detail-meta">
        <span className={`pill ${hueClass(questionTypeHue(question.type))}`}>{typeLabel(question.type)}</span>
        <span>第 {question.number} 题</span>
        {question.score > 0 ? <span>{question.score} 分</span> : null}
        <span>{[question.subject, question.grade].filter(Boolean).join(" · ") || "未标注学科年级"}</span>
      </div>
      <p className="school-bank-detail-sub">
        {question.creatorName ?? "未知教师"} 共享于 {sharedTimeText(question.sharedAt)}
      </p>

      <section aria-label="题干">
        <h3>题干</h3>
        <div className="school-bank-math">
          <MathText text={question.stem} />
        </div>
      </section>

      {images.length > 0 ? (
        <section aria-label="题图">
          <h3>题图</h3>
          <div className="school-bank-images">
            {images.map((asset) => (
              <img key={asset.id} src={asset.imageUrl ?? undefined} alt={asset.label || "题图"} loading="lazy" />
            ))}
          </div>
        </section>
      ) : null}

      {question.options && question.options.length > 0 ? (
        <section aria-label="选项">
          <h3>选项</h3>
          <ul className="school-bank-options">
            {question.options.map((option) => (
              <li key={option.key}>
                <b>{option.key}</b>
                <MathText text={option.content} />
              </li>
            ))}
          </ul>
        </section>
      ) : null}

      <section aria-label="答案">
        <h3>答案</h3>
        {question.answer ? (
          <div className="school-bank-math">
            <MathText text={question.answer} />
          </div>
        ) : (
          <p className="muted">暂无答案</p>
        )}
      </section>

      <section aria-label="解析">
        <h3>解析</h3>
        {question.analysis ? (
          <div className="school-bank-math">
            <MathText text={question.analysis} />
          </div>
        ) : (
          <p className="muted">暂无解析</p>
        )}
      </section>

      {(question.tags ?? []).length > 0 ? (
        <section aria-label="标签">
          <h3>标签</h3>
          <div className="school-bank-tags">
            {(question.tags ?? []).map((tag) => (
              <span key={tag.id} className="tag info">
                {tag.name}
              </span>
            ))}
          </div>
        </section>
      ) : null}

      <TraceSection question={question} />
    </div>
  );
}

function TraceSection({ question }: { question: SchoolQuestionDetail }) {
  const steps = traceToSteps(question.trace);
  const refs = question.trace?.references;
  const papers = refs?.papers ?? [];
  const assignments = refs?.assignments ?? [];
  return (
    <>
      <section aria-label="来源" data-question-trace>
        <h3>来源</h3>
        {steps.length === 0 ? <p className="muted">暂无来源记录</p> : <Stepper steps={steps} aria-label="题目来源时间线" />}
      </section>
      <section aria-label="引用" data-question-references>
        <h3>引用</h3>
        {papers.length === 0 && assignments.length === 0 ? (
          <p className="muted">本校还没有试卷或作业用到这道题</p>
        ) : (
          <div className="school-bank-refs">
            {papers.length > 0 ? (
              <div>
                <h4>试卷（{refs?.totalPapers ?? papers.length}）</h4>
                <ul>
                  {papers.map((paper) => (
                    <li key={paper.paperId}>
                      <b>{paper.title}</b>
                      <small>
                        {[paper.creatorName, sharedTimeText(paper.updatedAt)].filter(Boolean).join(" · ")}
                      </small>
                    </li>
                  ))}
                </ul>
                {refs ? <p className="muted">{referenceOverflow(refs.totalPapers, papers.length)}</p> : null}
              </div>
            ) : null}
            {assignments.length > 0 ? (
              <div>
                <h4>作业（{refs?.totalAssignments ?? assignments.length}）</h4>
                <ul>
                  {assignments.map((assignment) => (
                    <li key={assignment.assignmentId}>
                      <b>{assignment.title}</b>
                      <small>{sharedTimeText(assignment.createdAt)}</small>
                    </li>
                  ))}
                </ul>
                {refs ? <p className="muted">{referenceOverflow(refs.totalAssignments, assignments.length)}</p> : null}
              </div>
            ) : null}
          </div>
        )}
      </section>
    </>
  );
}

export function SchoolQuestionSheet({ questionId, onClose, onTakedown, takedownDisabled = false }: SchoolQuestionSheetProps) {
  const query = useSchoolQuestion(questionId);
  const question = query.data && query.data.id === questionId ? query.data : null;

  return (
    <Sheet
      open={questionId !== null}
      onClose={onClose}
      width={560}
      minWidth={420}
      maxWidth={760}
      title="校本题详情"
      className="school-bank-sheet"
      footer={
        <div className="school-bank-sheet-foot">
          <button type="button" className="btn" onClick={onClose}>
            关闭
          </button>
          <button
            type="button"
            className="btn"
            disabled={questionId === null || takedownDisabled}
            onClick={() => questionId && onTakedown(questionId)}
          >
            <ArrowDownToLine size={14} aria-hidden="true" /> 下架这道题
          </button>
        </div>
      }
    >
      {query.isError ? (
        <SchoolLoadError title="题目详情读取失败，可能已被下架" onRetry={() => void query.refetch()} />
      ) : question ? (
        <DetailBody question={question} />
      ) : query.isPending ? (
        <SkeletonRows rows={4} variant="question" label="正在读取题目" />
      ) : (
        <EmptyState title="没有找到这道题" />
      )}
    </Sheet>
  );
}
