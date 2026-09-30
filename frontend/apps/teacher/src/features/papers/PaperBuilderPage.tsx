/**
 * 组卷工作台（`/papers/new`、`/papers/:paperId`，Task 12，照 J-Builder；壳外全屏，路由自己包 `RequireAuth` +
 * `EducationScopeProvider`，R19）。这一层唯一持有草稿（`paperReducer`）、保存（`usePaperSave`，D3/R20）与离开拦截：
 *
 * - 取数：`/papers/new?ids=` → `fetchApprovedQuestions(ids)`（内部按 100 个一批，R18）→ `resolveInitialPaperQuestions` 保序 →
 *   `addQuestions`；新卷设置取当前教学范围（`newPaperDraft`）。`/papers/:paperId` → `usePaper` → `hydrate`，随即
 *   `markSaved(指纹)`——打开的就是服务端已保存的版本，状态从一开始就是「已保存」（打印可点、离开不拦）。
 *   `usePaper` 带 `refetchOnMount: "always"`，只拿挂载之后取回的数据建草稿（M-3：不拿缓存里过时的旧卷）。
 * - 500 题上限（M-4）：加题 / 智能补齐 / `?ids=` 由 reducer 按顺序截到 `PAPER_ITEM_LIMIT`，`draft.limitNotice` 一变就提示。
 * - 顶栏：「卷库」/ 标题 / 状态（+ 保存失败的文案）/ 两个打印按钮（仅「已保存且无改动」可点，新标签页打开打印页）/「保存到卷库」
 *   （保存中或没有题时禁用，防止重复创建）。保存成功跳 `/papers?paper={id}[&folder={id}]`，这次跳转不拦。
 * - 离开拦截：草稿与已保存基线不同就拦（不只看 `status === "dirty"`——保存失败时 `status` 是 `error`，改动同样没落库）；
 *   路由跳转 `useBlocker` → 页内确认，关页 `beforeunload`。只拦换页面，不拦同一路径改查询串。
 * - 三栏：`QuestionPicker` / `PaperPreview`（点题 → `ItemToolbar`）/ `BuilderSettings`。
 */
import { useCallback, useEffect, useLayoutEffect, useMemo, useReducer, useRef, useState } from "react";
import { Link, useBlocker, useNavigate, useParams, useSearchParams, type BlockerFunction } from "react-router";
import { ChevronLeft } from "lucide-react";
import { resolveInitialPaperQuestions } from "@jianti/domain";
import { ConfirmDialog, useEducationScope } from "@jianti/ui";

import {
  ApiError,
  fetchApprovedQuestions,
  usePaper,
  usePaperPresets,
  type BankQuestion,
  type Paper,
} from "@jianti/api-client";

import { BuilderSettings } from "./BuilderSettings";
import { canMoveItem, isNewDraftEdited, newPaperDraft, saveStatusLabel } from "./builderModel";
import { ItemToolbar } from "./ItemToolbar";
import { describePaperError } from "./paperErrors";
import { PaperPreview } from "./PaperPreview";
import { PAPER_ITEM_LIMIT, paperFingerprint, paperReducer, type PaperDraft } from "./paperReducer";
import { QuestionPicker } from "./QuestionPicker";
import { TemplateDialog } from "./TemplateDialog";
import { usePaperSave } from "./usePaperSave";
import "./papers.css";

const TITLE_MAX = 120;

type Notice = { kind: "success" | "error"; text: string };

function parseIds(raw: string | null): string[] {
  return (raw ?? "")
    .split(",")
    .map((id) => id.trim())
    .filter(Boolean);
}

function libraryHref(paper: Pick<Paper, "id" | "folderId">): string {
  const folder = paper.folderId ? `&folder=${encodeURIComponent(paper.folderId)}` : "";
  return `/papers?paper=${encodeURIComponent(paper.id)}${folder}`;
}

interface WorkspaceProps {
  createDraft: () => PaperDraft;
  /** 打开的是已保存的卷：挂载时把初始指纹设为已保存基线。 */
  openedSaved: boolean;
  /** `?ids=` 交接进来、挂载后要取回并加入的题。 */
  initialIds: string[];
  /** 打开的卷里 `inBank = false` 的题。 */
  initialUnavailable: string[];
}

function BuilderWorkspace({ createDraft, openedSaved, initialIds, initialUnavailable }: WorkspaceProps) {
  const navigate = useNavigate();
  const [initial] = useState(createDraft);
  const [draft, dispatch] = useReducer(paperReducer, initial);
  // 阶段 14 D3：预设版本。拉到（或刷新）后进草稿；拉取失败不阻断组卷，按内置 v1 排版。
  const presetsQuery = usePaperPresets();
  const presetVersions = presetsQuery.data?.presets;
  const presetsSettled = !presetsQuery.isPending;
  useEffect(() => {
    if (presetVersions) dispatch({ type: "setPresets", presets: presetVersions });
  }, [presetVersions]);
  const saver = usePaperSave(draft);
  const { markSaved } = saver;

  const [unavailable, setUnavailable] = useState<ReadonlySet<string>>(() => new Set(initialUnavailable));
  const [saveError, setSaveError] = useState<string | null>(null);
  const [notice, setNotice] = useState<Notice | null>(null);
  const [templateName, setTemplateName] = useState<string | null>(null);
  const [templateOpen, setTemplateOpen] = useState(false);
  const [loadingIds, setLoadingIds] = useState(initialIds.length > 0);

  useLayoutEffect(() => {
    if (openedSaved) markSaved(paperFingerprint(initial));
  }, [openedSaved, markSaved, initial]);

  // ---- 500 题上限（M-4）：reducer 按顺序取能放下的，超出的在这里提示 -----------------------------
  const limitNotice = draft.limitNotice ?? null;
  useEffect(() => {
    if (limitNotice) {
      setNotice({ kind: "error", text: `每份试卷最多 ${PAPER_ITEM_LIMIT} 题，已忽略超出的 ${limitNotice.dropped} 题` });
    }
  }, [limitNotice]);

  // ---- ?ids= 交接：取回卡片后按地址栏顺序加入 -------------------------------------------------
  const [idsToLoad] = useState(initialIds);
  useEffect(() => {
    if (idsToLoad.length === 0) return;
    // 新卷要等预设拉回来（或拉取失败）再加题：`setPresets` 只在「还没有题」时把新卷换成最新版预设。
    if (!presetsSettled) return;
    let cancelled = false;
    fetchApprovedQuestions(idsToLoad)
      .then((questions) => {
        if (cancelled) return;
        const ordered = resolveInitialPaperQuestions(questions, idsToLoad);
        if (ordered.length > 0) dispatch({ type: "addQuestions", questions: ordered });
        if (ordered.length < new Set(idsToLoad).size) {
          setNotice({ kind: "error", text: `有 ${new Set(idsToLoad).size - ordered.length} 道题已不在题库，没有加入试卷` });
        }
      })
      .catch(() => {
        if (!cancelled) setNotice({ kind: "error", text: "选中的题目没能载入，请回到题库重新选题" });
      })
      .finally(() => {
        if (!cancelled) setLoadingIds(false);
      });
    return () => {
      cancelled = true;
    };
  }, [idsToLoad, presetsSettled]);

  // ---- 未保存判断与离开拦截 ------------------------------------------------------------------------
  const fingerprint = paperFingerprint(draft);
  const unsaved =
    saver.savedFingerprint !== null
      ? fingerprint !== saver.savedFingerprint
      : isNewDraftEdited(draft, initial);
  const unsavedRef = useRef(unsaved);
  const bypassRef = useRef(false);
  useEffect(() => {
    unsavedRef.current = unsaved;
  });

  const blocker = useBlocker(
    useCallback<BlockerFunction>(
      ({ currentLocation, nextLocation }) =>
        !bypassRef.current && unsavedRef.current && currentLocation.pathname !== nextLocation.pathname,
      [],
    ),
  );

  useEffect(() => {
    function onBeforeUnload(event: BeforeUnloadEvent) {
      if (!unsavedRef.current) return;
      event.preventDefault();
      // 老浏览器（Chrome < 119 等）只认 returnValue 才弹确认。
      event.returnValue = "";
    }
    window.addEventListener("beforeunload", onBeforeUnload);
    return () => window.removeEventListener("beforeunload", onBeforeUnload);
  }, []);

  // ---- 保存与打印 --------------------------------------------------------------------------------
  const canSave = !saver.saving && draft.items.length > 0 && draft.title.trim() !== "";
  const canPrint = saver.status === "saved" && draft.paperId !== null;

  async function handleSave() {
    if (!canSave) return;
    setSaveError(null);
    try {
      const paper = await saver.save();
      bypassRef.current = true;
      navigate(libraryHref(paper));
    } catch (error) {
      setSaveError(describePaperError(error));
      if (error instanceof ApiError && error.code === "paper_question_unavailable") {
        const ids = error.extra.questionIds;
        if (Array.isArray(ids)) setUnavailable((current) => new Set([...current, ...ids.map(String)]));
      }
    }
  }

  function openPrint(suffix: "" | "/answers") {
    if (!canPrint || !draft.paperId) return;
    window.open(`/papers/${encodeURIComponent(draft.paperId)}/print${suffix}`, "_blank");
  }

  const inPaperIds = useMemo(() => new Set(draft.items.map((item) => item.questionId)), [draft.items]);
  const addQuestion = useCallback((question: BankQuestion) => dispatch({ type: "addQuestions", questions: [question] }), []);
  const selectQuestion = useCallback((id: string) => dispatch({ type: "selectQuestion", id }), []);

  function renderToolbar(id: string) {
    const item = draft.items.find((candidate) => candidate.questionId === id);
    if (!item) return null;
    return (
      <ItemToolbar
        score={item.score}
        canMoveUp={canMoveItem(draft.items, draft.questions, id, -1)}
        canMoveDown={canMoveItem(draft.items, draft.questions, id, 1)}
        onMove={(delta) => dispatch({ type: "moveItem", id, delta })}
        onScore={(score) => dispatch({ type: "setItemScore", id, score })}
        onRemove={() => {
          dispatch({ type: "removeItem", id });
          dispatch({ type: "selectQuestion", id: null });
        }}
      />
    );
  }

  const status = saver.status;

  return (
    <div className="pb-page">
      <header className="pb-topbar">
        <Link to="/papers" className="btn btn-small pb-back">
          <ChevronLeft size={14} aria-hidden="true" />
          卷库
        </Link>
        <span className="pb-divider" aria-hidden="true" />
        <input
          aria-label="试卷标题"
          className="pb-title-input"
          maxLength={TITLE_MAX}
          value={draft.title}
          onChange={(event) => dispatch({ type: "setTitle", value: event.target.value })}
        />
        <span className={`pb-status is-${status}`}>{saveStatusLabel(status)}</span>
        {status === "error" && saveError ? <span className="pb-status-error">{saveError}</span> : null}
        <span className="pb-spacer" />
        <button
          type="button"
          className="btn"
          disabled={!canPrint}
          title={canPrint ? undefined : "保存后可打印"}
          onClick={() => openPrint("")}
        >
          打印学生卷
        </button>
        <button
          type="button"
          className="btn"
          disabled={!canPrint}
          title={canPrint ? undefined : "保存后可打印"}
          onClick={() => openPrint("/answers")}
        >
          打印答案卷
        </button>
        <button type="button" className="btn btn-primary" disabled={!canSave} onClick={() => void handleSave()}>
          保存到卷库
        </button>
      </header>

      <div className="pb-body">
        <QuestionPicker
          subject={draft.settings.subject}
          stage={draft.settings.stage}
          inPaperIds={inPaperIds}
          onAdd={addQuestion}
        />
        <PaperPreview draft={draft} questions={draft.questions} onSelect={selectQuestion} renderToolbar={renderToolbar} />
        <BuilderSettings
          draft={draft}
          dispatch={dispatch}
          templateName={templateName}
          onPickPreset={(key) => {
            setTemplateName(null);
            dispatch({ type: "setPreset", value: key });
          }}
          onPickTemplate={(template) => {
            setTemplateName(template.name);
            dispatch({ type: "applyTemplate", template });
          }}
          onSaveAsTemplate={() => setTemplateOpen(true)}
          onSmartFill={(additions) => dispatch({ type: "applySmartFill", additions })}
          unavailableIds={unavailable}
          notice={loadingIds ? { kind: "success", text: "正在载入选中的题目…" } : notice}
          onDismissNotice={() => setNotice(null)}
        />
      </div>

      {templateOpen ? (
        <TemplateDialog
          settings={draft.settings}
          onClose={() => setTemplateOpen(false)}
          onSaved={(message) => {
            setTemplateOpen(false);
            setNotice({ kind: "success", text: message });
          }}
        />
      ) : null}

      <ConfirmDialog
        open={blocker.state === "blocked"}
        title="有未保存的修改，确定离开？"
        message="离开后这些修改不会保存。"
        confirmLabel="离开"
        cancelLabel="留下"
        tone="danger"
        onConfirm={() => blocker.proceed?.()}
        onCancel={() => blocker.reset?.()}
      />
    </div>
  );
}

function NewPaperBuilder() {
  const { subject, stage } = useEducationScope();
  const presets = usePaperPresets().data?.presets;
  const [searchParams] = useSearchParams();
  const idsParam = searchParams.get("ids") ?? "";
  // 教学范围从本机存储恢复是异步的（首帧是默认值）；新卷的学科学段跟着它，恢复后重建草稿。
  return (
    <BuilderWorkspace
      key={`${subject}|${stage}|${idsParam}`}
      createDraft={() => newPaperDraft(subject, stage, presets)}
      openedSaved={false}
      initialIds={parseIds(idsParam)}
      initialUnavailable={[]}
    />
  );
}

function SavedPaperBuilder({ paperId }: { paperId: string }) {
  // M-3：缓存里可能是旧数据（例如卷库里刚改名、失效后的重取还没回来就点了「继续编辑」）——拿它建草稿，
  // 教师一保存就把改名冲回去。所以挂载时一定重取（`refetchOnMount: "always"`），并且只用**挂载之后**
  // 取回来的那份建草稿（`isFetchedAfterMount && !isFetching`）。
  const paper = usePaper(paperId, { refetchOnMount: "always" });
  const presetsQuery = usePaperPresets();
  const presets = presetsQuery.data?.presets;
  // 只用第一次拿到的新数据建草稿：保存后 `["papers"]` 被失效重取，不能把教师正在改的草稿冲掉。
  const [opened, setOpened] = useState<Paper | null>(null);
  const fresh = paper.isFetchedAfterMount && !paper.isFetching && !paper.isError;
  if (paper.data && fresh && opened === null) setOpened(paper.data);

  // 记录了非 v1 版本的旧卷要等预设拉回来（或拉取失败）再打开，免得先按 v1 排一帧再跳；v1 卷不用等。
  const waitingForPresets = (opened?.settings.presetVersion ?? 1) > 1 && presetsQuery.isPending;

  if (opened && !waitingForPresets) {
    return (
      <BuilderWorkspace
        createDraft={() =>
          paperReducer(newPaperDraft(opened.settings.subject, opened.settings.stage, presets), {
            type: "hydrate",
            paper: opened,
          })
        }
        openedSaved
        initialIds={[]}
        initialUnavailable={opened.items.filter((item) => !item.inBank).map((item) => item.questionId)}
      />
    );
  }

  return (
    <div className="pb-page pb-page-state">
      {paper.isError ? (
        <>
          <p>{describePaperError(paper.error)}</p>
          <Link to="/papers" className="btn">
            回到卷库
          </Link>
        </>
      ) : (
        <p className="pb-hint">正在打开试卷…</p>
      )}
    </div>
  );
}

export function PaperBuilderPage() {
  const { paperId } = useParams<{ paperId: string }>();
  return paperId ? <SavedPaperBuilder key={paperId} paperId={paperId} /> : <NewPaperBuilder />;
}
