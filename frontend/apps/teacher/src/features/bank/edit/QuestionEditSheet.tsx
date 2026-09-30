/**
 * 09c §7.9（决策 52）：题库就地编辑面板。打开时 `GET /questions/{id}` 拿完整字段；保存只发改过的字段（不发 status），
 * 标签有变化时再 PUT tags。有改动时关闭、Esc、点遮罩、上一题 / 下一题都先问「放弃未保存的修改？」，另加 beforeunload。
 *
 * 面板一直挂着、由 `open` 控制（不按题目 id 换 `key`）：上一题 / 下一题只换 `questionId`，表单按 id 重新初始化；
 * 关上时清掉表单（滑出用的是关上前那一帧的内容），所以再打开同一道题一定是干净的表单。
 * 原卷对照开着时它是这个面板的「伙伴」（`Sheet` 的 `hasCompanion`）：Tab 在两块面板间循环，对照里按 Esc 只收起对照。
 */
import { ChevronLeft, ChevronRight, PanelLeft, Share2, Undo2, X } from "lucide-react";
import { useEffect, useId, useRef, useState } from "react";
import { Link } from "react-router";

import { useQuestion, type QuestionDetail } from "@jianti/api-client";
import { formatQuestionSource, formatVariationSource, presetTags, typeLabels, type EducationStage, type QuestionType } from "@jianti/domain";
import {
  LoopMark,
  MathText,
  SegmentedControl,
  Select,
  Sheet,
  SkeletonRows,
  hueVar,
  questionTypeHue,
  useConfirm,
  useToast,
} from "@jianti/ui";

import { reviewQuestionPath } from "../../review/reviewPaths";
import { describeBankError } from "../bankErrors";
import { OptionListEditor } from "./OptionListEditor";
import { draftFromQuestion, isChoiceType, isDirty, scoreIsValid, type QuestionDraft } from "./questionDraft";
import type { EditCard } from "./sourceRegions";
import { TagPicker } from "./TagPicker";
import { useSaveQuestionEdit } from "./useQuestionEditor";

export const DISCARD_CONFIRM_TITLE = "放弃未保存的修改？";
export const DISCARD_CONFIRM = { title: DISCARD_CONFIRM_TITLE, message: "这道题改过的内容还没保存。", confirmLabel: "放弃修改", tone: "danger" } as const;

const TYPE_OPTIONS = (Object.keys(typeLabels) as QuestionType[]).map((value) => ({ value, label: typeLabels[value], dot: hueVar(questionTypeHue(value)) }));
const STEM_MODES = [
  { value: "edit", label: "编辑" },
  { value: "preview", label: "预览" },
] as const;

export interface QuestionEditSheetProps {
  open: boolean;
  questionId: string;
  /** 当前这一页的卡片（上一题 / 下一题在这里走；不在这一页时两个按钮禁用）。 */
  pageItems: readonly { id: string }[];
  /** 这张卡片的快照（来源行、变式信息、文档名），可能为 null（URL 打开的题不在当前页）。 */
  card: EditCard | null;
  compareOpen: boolean;
  onToggleCompare: () => void;
  onNavigate: (questionId: string) => void;
  onClose: () => void;
  onSaved: (questionId: string, number: string) => void;
  onDirtyChange: (dirty: boolean) => void;
  onWidthChange: (width: number) => void;
  /** 取到题目详情时回报（刷新打开、卡片不在当前页时，页面用它给原卷对照拼卡片）。 */
  onLoaded?: (detail: QuestionDetail) => void;
  /** 单题「共享到校本库 / 取消共享」快捷操作（14 D4，确认与请求在页面）；不传则不显示。 */
  onSetVisibility?: (questionId: string, visibility: "school" | "private") => void;
  /** 页面确认这是自己的校本题时才给「取消共享」（「我的」范围）。 */
  canUnshare?: boolean;
  sharePending?: boolean;
  subject: string;
  stage: EducationStage;
}

interface FormState {
  id: string;
  original: QuestionDraft;
  draft: QuestionDraft;
  savedAt: number | null;
  fieldError: string | null;
}

function isVariationCard(card: EditCard): boolean {
  return card.isVariation || card.document.origin === "generated";
}

/** 副标题：原卷题「文档 · 节 · 第 N 题 · 时间 上传」；变式题「变式 · 源自《…》 · 时间 生成」。 */
function subtitleOf(card: EditCard | null, number: string): string {
  if (!card) return number ? `第 ${number} 题` : "";
  const first = card.sources?.[0];
  if (isVariationCard(card)) {
    const detail = first ? formatQuestionSource({ ...first, sourceRemoved: false }).detail : "";
    // 合成文档的来源（`origin = "generated"`，11 阶段契约）detail 就是采用时间「9月27日 23:48」（解析不了是「时间未知」）；
    // 旧数据按原卷格式「… 上传」。
    const time = first?.origin === "generated" ? (detail === "时间未知" ? "" : detail) : detail.endsWith(" 上传") ? detail.replace(/ 上传$/, "") : "";
    const generated = time ? ` · ${time} 生成` : "";
    return `${formatVariationSource(card.document.documentName)}${generated}`;
  }
  if (!first) return card.document.documentName;
  const source = formatQuestionSource(first);
  return `${source.title} · ${source.detail}`;
}

export function QuestionEditSheet({
  open, questionId, pageItems, card, compareOpen, onToggleCompare, onNavigate, onClose, onSaved, onDirtyChange, onWidthChange, onLoaded, onSetVisibility, canUnshare = false, sharePending = false, subject, stage,
}: QuestionEditSheetProps) {
  const detail = useQuestion(open ? questionId : null);
  const saveEdit = useSaveQuestionEdit();
  const confirm = useConfirm();
  const toast = useToast();
  const compareButtonRef = useRef<HTMLButtonElement>(null);
  const ids = useId().replace(/:/g, "");
  const [stemMode, setStemMode] = useState<"edit" | "preview">("edit");

  // 表单按题目 id 初始化：换了题（上一题 / 下一题）先清掉，新题的数据到了再建。
  const [form, setForm] = useState<FormState | null>(null);
  const data = detail.data && detail.data.id === questionId ? detail.data : undefined;
  // 关上时也清掉：再打开同一道题（浏览器后退、再点一次「编辑」）从服务端数据重新开始，不带回放弃掉的草稿。
  // 关闭时面板滑出用的是关上前那一帧的内容，清掉不影响滑出。
  if (form && (form.id !== questionId || !open)) setForm(null);
  else if (!form && open && data) {
    const initial = draftFromQuestion(data);
    setForm({ id: questionId, original: initial, draft: initial, savedAt: null, fieldError: null });
  }
  const current = form && form.id === questionId ? form : null;
  const dirty = current ? isDirty(current.original, current.draft) : false;
  const saving = saveEdit.isPending;

  const resetSave = saveEdit.reset;
  useEffect(() => {
    resetSave();
    setStemMode("edit");
  }, [questionId, open, resetSave]);

  const loadedRef = useRef(onLoaded);
  useEffect(() => {
    loadedRef.current = onLoaded;
  });
  useEffect(() => {
    if (data) loadedRef.current?.(data);
  }, [data]);

  useEffect(() => onDirtyChange(dirty), [dirty, onDirtyChange]);

  // 原卷对照收起（× 或在里面按 Esc）时焦点跟着没了：放回「原卷对照」按钮。
  const compareWasOpen = useRef(compareOpen);
  useEffect(() => {
    const wasOpen = compareWasOpen.current;
    compareWasOpen.current = compareOpen;
    if (!wasOpen || compareOpen || !open) return;
    const active = document.activeElement;
    if (!active || active === document.body || active.closest("[data-ui-sheet-companion]")) compareButtonRef.current?.focus({ preventScroll: true });
  }, [compareOpen, open]);
  useEffect(() => {
    if (!dirty) return;
    const onBeforeUnload = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = ""; // 老一些的浏览器只认这个
    };
    window.addEventListener("beforeunload", onBeforeUnload);
    return () => window.removeEventListener("beforeunload", onBeforeUnload);
  }, [dirty]);

  const index = pageItems.findIndex((item) => item.id === questionId);
  const number = current?.original.number ?? data?.number ?? card?.number ?? "";
  const type = current?.original.type ?? (data?.type as QuestionType | undefined);
  const answerMissing = data?.answerStatus === "missing";
  const variation = card ? isVariationCard(card) : false;
  const reviewable = card !== null && !variation && !card.document.sourceRemoved;

  async function confirmDiscard(): Promise<boolean> {
    return !dirty || (await confirm(DISCARD_CONFIRM));
  }
  async function guardedClose() {
    if (await confirmDiscard()) onClose();
  }
  async function guardedNavigate(delta: -1 | 1) {
    const next = pageItems[index + delta];
    if (next && (await confirmDiscard())) onNavigate(next.id);
  }

  function edit(patch: Partial<QuestionDraft>) {
    setForm((state) => (state ? { ...state, draft: { ...state.draft, ...patch }, fieldError: "score" in patch ? null : state.fieldError } : state));
  }

  function discard() {
    saveEdit.reset();
    setForm((state) => (state ? { ...state, draft: state.original, fieldError: null } : state));
  }

  function save() {
    if (!current || !data || saving) return;
    const draft = current.draft;
    if (!scoreIsValid(draft.score)) {
      setForm((state) => (state ? { ...state, fieldError: "分值要是数字" } : state));
      return;
    }
    saveEdit.mutate(
      { question: data, original: current.original, draft },
      {
        onSuccess: () => {
          setForm((state) => (state && state.id === questionId ? { ...state, original: draft, savedAt: Date.now() } : state));
          toast({ text: `已保存第 ${draft.number} 题` });
          onSaved(questionId, draft.number);
        },
      },
    );
  }

  const stateClass = dirty ? "state dirty" : current?.savedAt ? "state saved" : "state";
  const stateText = dirty ? "有未保存的修改" : current?.savedAt ? "已保存 · 刚刚" : "改完点保存，题库里这道题会同步更新";

  const header = (
    <header className="qd-head">
      <span className="qd-step">
        <button type="button" className="ui-icon-btn" aria-label="上一题" disabled={saving || index <= 0} onClick={() => void guardedNavigate(-1)}>
          <ChevronLeft size={16} aria-hidden="true" />
        </button>
        <span className="num">{index >= 0 ? `${index + 1} / ${pageItems.length}` : "—"}</span>
        <button type="button" className="ui-icon-btn" aria-label="下一题" disabled={saving || index < 0 || index >= pageItems.length - 1} onClick={() => void guardedNavigate(1)}>
          <ChevronRight size={16} aria-hidden="true" />
        </button>
      </span>
      <div className="qd-title">
        <h2>
          第 {number} 题{type ? ` · ${typeLabels[type]}` : ""}
          {answerMissing ? <span className="tag attention">无答案</span> : null}
        </h2>
        <p>{subtitleOf(card, number)}</p>
      </div>
      <button type="button" className="ui-icon-btn" aria-label="关闭" onClick={() => void guardedClose()}>
        <X size={16} aria-hidden="true" />
      </button>
    </header>
  );

  const footer = (
    <>
      <span className={stateClass}>{stateText}</span>
      <span className="grow" />
      <button type="button" className="btn btn-ghost" disabled={!dirty || saving} onClick={discard}>
        放弃修改
      </button>
      <button type="button" className="btn btn-primary" disabled={!dirty || saving} onClick={save}>
        {saving ? (
          <>
            <LoopMark size={16} animated tone="current" /> 保存中…
          </>
        ) : (
          "保存"
        )}
      </button>
    </>
  );

  let body;
  if (current) {
    const draft = current.draft;
    const catalog = presetTags(subject, stage);
    body = (
      <form className="form" noValidate onSubmit={(event) => event.preventDefault()}>
        <div className="form-row">
          <div className="field">
            <span id={`${ids}-type`}>题型</span>
            <Select<QuestionType> labelledBy={`${ids}-type`} value={draft.type} options={TYPE_OPTIONS} onChange={(value) => edit({ type: value })} />
          </div>
          <label className="field">
            <span>分值</span>
            <input className="input num" inputMode="decimal" value={draft.score} aria-invalid={current.fieldError ? true : undefined} onChange={(event) => edit({ score: event.target.value })} />
            {current.fieldError ? <span className="field-error" role="alert">{current.fieldError}</span> : null}
          </label>
          <label className="field">
            <span>题号</span>
            <input className="input num" value={draft.number} onChange={(event) => edit({ number: event.target.value })} />
          </label>
        </div>
        <div className="field">
          <div className="field-head">
            <span id={`${ids}-stem`}>题干</span>
            <SegmentedControl<"edit" | "preview"> id={`${ids}-stem-mode`} ariaLabel="题干显示" size="sm" value={stemMode} onChange={setStemMode} options={STEM_MODES} />
          </div>
          {stemMode === "edit" ? (
            <textarea className="input ta" rows={3} aria-labelledby={`${ids}-stem`} value={draft.stem} onChange={(event) => edit({ stem: event.target.value })} />
          ) : (
            <div className="stem-preview">
              <MathText text={draft.stem} />
            </div>
          )}
          <span className="field-hint">公式写在 $…$ 里，保存后按公式显示</span>
        </div>
        {isChoiceType(draft.type) ? (
          <div className="field">
            <span id={`${ids}-opts`}>选项</span>
            <OptionListEditor labelledBy={`${ids}-opts`} options={draft.options} onChange={(options) => edit({ options })} />
          </div>
        ) : null}
        <label className="field">
          <span>答案</span>
          <textarea className="input ta" rows={2} value={draft.answer} placeholder={draft.answer ? undefined : "这道题还没有答案，可以直接补上"} onChange={(event) => edit({ answer: event.target.value })} />
        </label>
        <label className="field">
          <span>解析</span>
          <textarea className="input ta" rows={3} value={draft.analysis} onChange={(event) => edit({ analysis: event.target.value })} />
        </label>
        <div className="field">
          <span id={`${ids}-tags`}>知识点</span>
          <TagPicker labelledBy={`${ids}-tags`} value={draft.tags} catalog={catalog} onChange={(tags) => edit({ tags })} />
        </div>
      </form>
    );
  } else if (detail.isError) {
    body = (
      <p className="bank-notice error" role="alert">
        {describeBankError(detail.error)}
      </p>
    );
  } else {
    body = <SkeletonRows rows={4} variant="question" label="正在读取这道题…" />;
  }

  return (
    <Sheet
      open={open}
      onClose={() => void guardedClose()}
      width={600}
      minWidth={480}
      maxWidth={760}
      storageKey="jianti.bank.editW"
      ariaLabel={number ? `编辑第 ${number} 题` : "编辑题目"}
      className="question-edit-sheet"
      // 51：Sheet 的遮罩在 zIndex − 2 = 49，原卷对照（50）夹在遮罩之上、编辑面板之下，像从编辑面板后面滑出。
      zIndex={51}
      hasCompanion={compareOpen}
      initialFocus={compareButtonRef}
      onWidthChange={onWidthChange}
      header={header}
      footer={footer}
    >
      <div className="qd-bar">
        <button ref={compareButtonRef} type="button" className="btn btn-sm" aria-pressed={compareOpen} onClick={onToggleCompare}>
          <PanelLeft size={14} aria-hidden="true" /> 原卷对照
        </button>
        {onSetVisibility && data?.visibility === "private" ? (
          <button type="button" className="btn btn-ghost btn-sm" data-share-action disabled={sharePending} onClick={() => onSetVisibility(questionId, "school")}>
            <Share2 size={14} aria-hidden="true" /> 共享到校本库
          </button>
        ) : null}
        {onSetVisibility && canUnshare && data?.visibility === "school" ? (
          <button type="button" className="btn btn-ghost btn-sm" data-unshare-action disabled={sharePending} onClick={() => onSetVisibility(questionId, "private")}>
            <Undo2 size={14} aria-hidden="true" /> 取消共享
          </button>
        ) : null}
        {card && reviewable ? (
          <Link className="btn btn-ghost btn-sm" to={reviewQuestionPath(card.documentId, questionId)}>
            在审核台打开
          </Link>
        ) : null}
      </div>
      <div className="qd-body">{body}</div>
      {saveEdit.isError ? (
        <p className="bank-notice error qd-error" role="alert">
          {describeBankError(saveEdit.error)}
        </p>
      ) : null}
    </Sheet>
  );
}
