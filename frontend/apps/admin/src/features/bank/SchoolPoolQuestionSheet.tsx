/**
 * 待采纳池的单题详情侧拉面板（GET /platform/school-questions/{id}）：题干、选项、答案、解析、题图、来源追溯，
 * 底部「采纳到公共题库」。学校名对运营可见。采纳走页面的同一条流程（结果汇总在页面顶部）。
 */
import { BookCheck } from "lucide-react";

import { typeLabels } from "@jianti/domain";
import { useSchoolQuestionDetail, type SchoolPoolQuestionDetail } from "@jianti/api-client";
import { EmptyState, MathText, Sheet, SkeletonRows, hueClass, questionTypeHue } from "@jianti/ui";

import { TraceSection } from "./TraceSections";

interface SchoolPoolQuestionSheetProps {
  questionId: string | null;
  onClose: () => void;
  onAdopt: (question: SchoolPoolQuestionDetail) => void;
  adopting?: boolean;
}

function typeLabel(type: string): string {
  return (typeLabels as Record<string, string>)[type] ?? type;
}

function Block({ label, text }: { label: string; text: string }) {
  return (
    <section aria-label={label}>
      <h3>{label}</h3>
      {text ? (
        <div className="pool-sheet-math">
          <MathText text={text} />
        </div>
      ) : (
        <p className="muted">暂无{label}</p>
      )}
    </section>
  );
}

function Body({ question }: { question: SchoolPoolQuestionDetail }) {
  const images = (question.assets ?? []).filter((asset) => Boolean(asset.imageUrl));
  return (
    <div className="pool-sheet" data-pool-detail={question.id}>
      <div className="pool-sheet-meta">
        <span className={`pill ${hueClass(questionTypeHue(question.type))}`}>{typeLabel(question.type)}</span>
        <span>{question.tenantName}</span>
        <span>第 {question.number} 题</span>
        {question.score > 0 ? <span>{question.score} 分</span> : null}
        <span>{[question.subject, question.grade].filter(Boolean).join(" · ") || "未标注学科年级"}</span>
        {question.adoptedQuestionId ? <span className="pill green">已采纳</span> : <span className="pill gray">待采纳</span>}
      </div>

      <Block label="题干" text={question.stem} />

      {images.length > 0 ? (
        <section aria-label="题图">
          <h3>题图</h3>
          <div className="pool-sheet-images">
            {images.map((asset) => (
              <img key={asset.id} src={asset.imageUrl ?? undefined} alt={asset.label || "题图"} loading="lazy" />
            ))}
          </div>
        </section>
      ) : null}

      {question.options && question.options.length > 0 ? (
        <section aria-label="选项">
          <h3>选项</h3>
          <ul className="pool-sheet-options">
            {question.options.map((option) => (
              <li key={option.key}>
                <b>{option.key}</b>
                <MathText text={option.content} />
              </li>
            ))}
          </ul>
        </section>
      ) : null}

      <Block label="答案" text={question.answer} />
      <Block label="解析" text={question.analysis} />

      {(question.tags ?? []).length > 0 ? (
        <section aria-label="标签">
          <h3>标签</h3>
          <div className="pool-sheet-tags">
            {(question.tags ?? []).map((tag) => (
              <span key={tag.id} className="tag info">
                {tag.name}
              </span>
            ))}
          </div>
        </section>
      ) : null}

      <TraceSection trace={question.trace} />
    </div>
  );
}

export function SchoolPoolQuestionSheet({ questionId, onClose, onAdopt, adopting = false }: SchoolPoolQuestionSheetProps) {
  const query = useSchoolQuestionDetail(questionId);
  const question = query.data && query.data.id === questionId ? query.data : null;
  const adopted = question?.adoptedQuestionId != null;

  return (
    <Sheet
      open={questionId !== null}
      onClose={onClose}
      width={580}
      minWidth={440}
      maxWidth={780}
      title="待采纳题详情"
      className="pool-question-sheet"
      footer={
        <div className="pool-sheet-foot">
          <button type="button" className="btn" onClick={onClose}>
            关闭
          </button>
          <button
            type="button"
            className="btn btn-primary"
            data-pool-adopt
            disabled={!question || adopted || adopting}
            onClick={() => question && onAdopt(question)}
          >
            <BookCheck size={14} aria-hidden="true" /> {adopted ? "已采纳" : adopting ? "采纳中…" : "采纳到公共题库"}
          </button>
        </div>
      }
    >
      {query.isError ? (
        <div className="form-error" role="alert">
          <span>题目读取失败，可能已从校本共享池里撤下。</span>
          <button type="button" className="btn btn-small" onClick={() => void query.refetch()}>
            重试
          </button>
        </div>
      ) : question ? (
        <Body question={question} />
      ) : query.isPending ? (
        <SkeletonRows rows={5} variant="question" label="正在读取题目…" />
      ) : (
        <EmptyState title="没有选中题目" />
      )}
    </Sheet>
  );
}
