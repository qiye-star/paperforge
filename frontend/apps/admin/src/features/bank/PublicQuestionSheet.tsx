/**
 * 公共题详情 / 修正侧拉面板（GET / PATCH /platform/public-questions/{id}）。
 * 修正只带改动的字段；公共题被引用，所以只能下架不能删除，面板里明说。
 */
import { useState } from "react";
import { ArrowDownToLine, ArrowUpFromLine, Plus, Trash2 } from "lucide-react";

import { typeLabels } from "@jianti/domain";
import { usePublicQuestion, useUpdatePublicQuestion, type PublicQuestionDetail } from "@jianti/api-client";
import { EmptyState, MathText, Select, Sheet, SkeletonRows, useToast } from "@jianti/ui";

import { ReferencesSection, TraceSection } from "./TraceSections";
import {
  buildPatch,
  describeUpdateError,
  formFromDetail,
  isChoiceType,
  isEmptyPatch,
  nextOptionKey,
  validateForm,
  type PublicQuestionForm,
} from "./publicBankModel";

interface PublicQuestionSheetProps {
  questionId: string | null;
  onClose: () => void;
  onTakedown: (questionId: string) => void;
  onRepublish: (questionId: string) => void;
  busy?: boolean;
}

const TYPE_OPTIONS = (Object.keys(typeLabels) as (keyof typeof typeLabels)[]).map((value) => ({
  value,
  label: typeLabels[value],
}));

interface FormBodyProps {
  detail: PublicQuestionDetail;
  onClose: () => void;
  onTakedown: (id: string) => void;
  onRepublish: (id: string) => void;
  busy: boolean;
}

function FormBody({ detail, onClose, onTakedown, onRepublish, busy }: FormBodyProps) {
  const toast = useToast();
  const update = useUpdatePublicQuestion();
  const [form, setForm] = useState<PublicQuestionForm>(() => formFromDetail(detail));
  const [error, setError] = useState<string | null>(null);
  const patch = buildPatch(detail, form);
  const dirty = !isEmptyPatch(patch);
  const takenDown = detail.publicStatus === "taken_down";
  const images = (detail.assets ?? []).filter((asset) => Boolean(asset.imageUrl));

  function set<K extends keyof PublicQuestionForm>(key: K, value: PublicQuestionForm[K]) {
    setError(null);
    setForm((current) => ({ ...current, [key]: value }));
  }

  async function save() {
    const invalid = validateForm(form);
    if (invalid) {
      setError(invalid);
      return;
    }
    if (!dirty) return;
    setError(null);
    try {
      await update.mutateAsync({ id: detail.id, body: patch });
      toast({ kind: "done", text: "已保存，引用这道题的试卷会自动使用修正后的内容" });
    } catch (err) {
      setError(describeUpdateError(err));
    }
  }

  return (
    <>
      <div className="public-bank-detail" data-public-detail={detail.id}>
        <div className="public-bank-detail-meta">
          <span className={takenDown ? "pill gray" : "pill green"}>{takenDown ? "已下架" : "公共"}</span>
          <span>第 {detail.number} 题</span>
          <span>{[detail.subject, detail.grade].filter(Boolean).join(" · ") || "未标注学科年级"}</span>
        </div>
        <p className="public-bank-refs" data-public-refs>
          被 <b>{detail.paperItemCount}</b> 份试卷、<b>{detail.assignmentItemCount}</b> 个作业引用。公共题不能删除，只能下架；
          修正会同步到所有引用它的试卷。
        </p>

        <label className="field">
          <span>题型</span>
          <Select
            ariaLabel="题型"
            value={form.type}
            options={TYPE_OPTIONS}
            onChange={(value) => set("type", value)}
          />
        </label>

        <label className="field">
          <span>题干</span>
          <textarea
            className="input public-bank-textarea"
            aria-label="题干"
            rows={5}
            value={form.stem}
            onChange={(event) => set("stem", event.target.value)}
          />
        </label>
        <div className="public-bank-preview" aria-label="题干预览">
          <MathText text={form.stem} />
        </div>

        {images.length > 0 ? (
          <div className="public-bank-images">
            {images.map((asset) => (
              <img key={asset.id} src={asset.imageUrl ?? undefined} alt={asset.label || "题图"} loading="lazy" />
            ))}
          </div>
        ) : null}

        {isChoiceType(form.type) ? (
          <fieldset className="public-bank-options">
            <legend>选项</legend>
            {form.options.map((option, index) => (
              <div key={index} className="public-bank-option-row">
                <input
                  className="input public-bank-option-key"
                  aria-label={`选项 ${index + 1} 编号`}
                  value={option.key}
                  onChange={(event) =>
                    set("options", form.options.map((item, i) => (i === index ? { ...item, key: event.target.value } : item)))
                  }
                />
                <input
                  className="input"
                  aria-label={`选项 ${index + 1} 内容`}
                  value={option.content}
                  onChange={(event) =>
                    set("options", form.options.map((item, i) => (i === index ? { ...item, content: event.target.value } : item)))
                  }
                />
                <button
                  type="button"
                  className="btn btn-small btn-ghost"
                  aria-label={`删除选项 ${index + 1}`}
                  onClick={() => set("options", form.options.filter((_, i) => i !== index))}
                >
                  <Trash2 size={13} aria-hidden="true" />
                </button>
              </div>
            ))}
            <button
              type="button"
              className="btn btn-small"
              onClick={() => set("options", [...form.options, { key: nextOptionKey(form.options), content: "" }])}
            >
              <Plus size={13} aria-hidden="true" /> 添加选项
            </button>
          </fieldset>
        ) : null}

        <label className="field">
          <span>答案</span>
          <textarea
            className="input public-bank-textarea"
            aria-label="答案"
            rows={2}
            value={form.answer}
            onChange={(event) => set("answer", event.target.value)}
          />
        </label>
        <label className="field">
          <span>解析</span>
          <textarea
            className="input public-bank-textarea"
            aria-label="解析"
            rows={4}
            value={form.analysis}
            onChange={(event) => set("analysis", event.target.value)}
          />
        </label>
        <div className="public-bank-two">
          <label className="field">
            <span>分值</span>
            <input
              className="input"
              type="number"
              min={0}
              step="any"
              aria-label="分值"
              value={form.score}
              onChange={(event) => set("score", event.target.value)}
            />
          </label>
          <label className="field">
            <span>标签（用逗号或顿号分隔）</span>
            <input className="input" aria-label="标签" value={form.tags} onChange={(event) => set("tags", event.target.value)} />
          </label>
        </div>

        <TraceSection trace={detail.trace} />
        <ReferencesSection references={detail.trace.references} />

        {error ? (
          <p className="form-error" role="alert" data-public-error>
            {error}
          </p>
        ) : null}
      </div>
      <div className="public-bank-sheet-foot" data-public-foot>
        <button type="button" className="btn" onClick={onClose}>
          关闭
        </button>
        {takenDown ? (
          <button type="button" className="btn" disabled={busy} data-public-republish onClick={() => onRepublish(detail.id)}>
            <ArrowUpFromLine size={14} aria-hidden="true" /> 重新上架
          </button>
        ) : (
          <button type="button" className="btn" disabled={busy} data-public-takedown onClick={() => onTakedown(detail.id)}>
            <ArrowDownToLine size={14} aria-hidden="true" /> 下架
          </button>
        )}
        <button
          type="button"
          className="btn btn-primary"
          disabled={!dirty || update.isPending}
          data-public-save
          onClick={() => void save()}
        >
          {update.isPending ? "保存中…" : "保存修正"}
        </button>
      </div>
    </>
  );
}

export function PublicQuestionSheet({ questionId, onClose, onTakedown, onRepublish, busy = false }: PublicQuestionSheetProps) {
  const query = usePublicQuestion(questionId);
  const detail = query.data && query.data.id === questionId ? query.data : null;
  return (
    <Sheet open={questionId !== null} onClose={onClose} width={580} minWidth={440} maxWidth={780} title="公共题详情" className="public-bank-sheet">
      {query.isError ? (
        <div className="form-error" role="alert">
          <span>题目读取失败，可能已被移除。</span>
          <button type="button" className="btn btn-small" onClick={() => void query.refetch()}>
            重试
          </button>
        </div>
      ) : detail ? (
        <FormBody
          key={detail.id}
          detail={detail}
          onClose={onClose}
          onTakedown={onTakedown}
          onRepublish={onRepublish}
          busy={busy}
        />
      ) : query.isPending ? (
        <SkeletonRows rows={6} variant="question" label="正在读取题目…" />
      ) : (
        <EmptyState title="没有选中题目" />
      )}
    </Sheet>
  );
}
