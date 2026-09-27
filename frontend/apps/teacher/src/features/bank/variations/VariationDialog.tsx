/**
 * 「生成变式题」对话框（docs/rebuild/11 §1.2/§4、Task 16 brief；文案与布局照旧 `components/QuestionBank.tsx:650-715`，
 * 沿用旧 `.variation-dialog*` 样式）。
 *
 * 状态全在 `useVariationRun`（`variationRunMachine` 纯 reducer）里：这里只持有表单参数。
 * - 编辑 / 失败：参数表单（质量模式卡片、难度、数量、题图工具、命题模型、审校模型（仅独立审校）、重点变化、补充要求），
 *   失败时表单上方给 `describeBankError` 的文案，「开始生成」即重试（键换没换由状态机决定）；
 *   **网络中断保留了键时（`pendingReplay`）锁住参数、主按钮换成「重试」**——服务端按键重放、不看参数，这时改了参数
 *   也拿不到改过的结果；点「取消」不会立刻放行去改参数——见下面「关闭」一段，这个键可能还有候选没取走，会先查一次。
 * - 运行中：三步进度，**当前步来自轮询到的真实阶段**（`generating`/`validating`/`reviewing`）；
 * - 审阅：`CandidateReview`。
 *
 * 关闭（右上角、取消、Esc、点背景）：有候选时等于「放弃本批」，否则直接关；运行、采用、放弃进行中不可关闭。
 * **待重放（`pendingReplay`）时关闭会先按键查一次**（final-review-D M3，`useVariationRun.
 * checkReplayBeforeClose`）：这个键可能已经在服务端跑完/还在跑，直接关闭会把它的结果晾在一边、重开又是
 * 新键再计费一次。候选已就绪就转去审阅、还在跑就回到运行中（两种都不关闭），只有查不到 / 是终态 / 请求本身
 * 失败 / 超时才真的关闭——**这一次查是有界的**（残留轮修正）：一次尝试不重试
 * （`fetchVariationRunByKey(key, { maxAttempts: 1, signal })`），`REPLAY_CHECK_TIMEOUT_MS`
 * （约 5 s）没回来就 abort，不会像轮询那样叠上 `http.ts` 默认的 5 次退避、把控件锁住 7.5 s 以上
 * 却什么都不说；查的这段时间（`checkingReplay`）底注换成「正在确认本批是否已生成…」（可见反馈，
 * 不只是按钮变灰），关闭类操作与「重试」都锁住，防止和这次查一起抢跑。
 * 骨架照 `settings/shared/ConfirmDialog.tsx`：Esc、点背景（只认点在遮罩本身）、打开时焦点落到对话框上。
 * 对话框只在 `BankPage` 有变式来源时挂载、按来源 id 换 key——每次打开都是新状态机、新幂等键。
 * `onActiveChange(active)`：一旦发出过请求（阶段离开 editing）就报 `true`，页面据此不再因为重新拉取的数据里
 * 暂时找不到这张卡片而卸载对话框（生成还在跑、候选还没处理，卸载 = 候选成孤儿、重开再计费一次）。
 */
import { useEffect, useId, useRef, useState } from "react";
import { Check, LoaderCircle, RotateCw, WandSparkles, X } from "lucide-react";

import { useModelProfiles, type BankQuestion, type components } from "@jianti/api-client";
import { MathText } from "@jianti/ui";

import { stripLeadingQuestionNumber } from "../questionText";
import { CandidateReview } from "./CandidateReview";
import { useVariationRun, type VariationParams } from "./useVariationRun";
import type { VariationQualityMode } from "./variationNotices";
import type { VariationRunStatus } from "./variationRunMachine";

import "./variations.css";

type Schemas = components["schemas"];
type VariationDifficulty = Schemas["VariationDifficulty"];
type VariationDiagramMode = Schemas["VariationDiagramMode"];

export interface VariationDialogProps {
  /** 变式来源（题库卡片，已是主版本）。 */
  question: BankQuestion;
  onClose: () => void;
  /** 采用成功：新入库的题数与这批的质量模式（页面据此给提示，见 `variationNotices.ts`）。 */
  onAccepted: (accepted: number, qualityMode: VariationQualityMode) => void;
  /** 放弃本批成功。 */
  onDiscarded: () => void;
  /** 是否已经发出过请求（阶段不是 editing）；挂载时报一次，之后变化时报。 */
  onActiveChange?: (active: boolean) => void;
}

const DIFFICULTY_OPTIONS: ReadonlyArray<{ value: VariationDifficulty; label: string }> = [
  { value: "easier", label: "更简单" },
  { value: "similar", label: "难度相近" },
  { value: "harder", label: "更有挑战" },
  { value: "mixed", label: "由易到难" },
];

/** 进度三步与它们对应的运行阶段。 */
const STEP_STAGES: readonly VariationRunStatus[] = ["generating", "validating", "reviewing"];

function stepClass(index: number, stage: VariationRunStatus | null, quick: boolean): "done" | "active" | "pending" | "skipped" {
  if (quick && index === 2) return "skipped";
  const current = stage ? STEP_STAGES.indexOf(stage) : -1;
  if (current < 0 || index > current) return "pending";
  return index < current ? "done" : "active";
}

export function VariationDialog({ question, onClose, onAccepted, onDiscarded, onActiveChange }: VariationDialogProps) {
  const titleId = useId();
  const dialogRef = useRef<HTMLElement>(null);
  const runner = useVariationRun(question.id);
  const { state } = runner;
  const profiles = useModelProfiles();
  const enabledProfiles = (profiles.data?.items ?? []).filter((profile) => profile.enabled);

  // 待重放时点关闭：先按键查一次（D-M3），期间锁住关闭类操作，防止重复触发或与「重试」的 POST 抢跑。
  const [checkingReplay, setCheckingReplay] = useState(false);
  const [qualityMode, setQualityMode] = useState<VariationQualityMode>("reviewed");
  const [difficulty, setDifficulty] = useState<VariationDifficulty>("similar");
  const [count, setCount] = useState(2);
  const [diagramMode, setDiagramMode] = useState<VariationDiagramMode>("auto");
  const [generatorProfileId, setGeneratorProfileId] = useState("");
  const [reviewerProfileId, setReviewerProfileId] = useState("");
  const [focus, setFocus] = useState("");
  const [instructions, setInstructions] = useState("");

  const running = state.phase === "running";
  const hasCandidates = state.run !== null && (state.phase === "reviewing" || state.phase === "accepting" || state.phase === "done");
  const busy = running || state.phase === "accepting" || runner.discarding || checkingReplay;
  const reviewed = qualityMode === "reviewed";
  /** 网络中断、键保留着等重放：参数不能再改。 */
  const locked = state.phase === "failed" && state.pendingReplay;
  const active = state.phase !== "editing";

  useEffect(() => {
    onActiveChange?.(active);
  }, [active, onActiveChange]);

  function submit() {
    const params: VariationParams = {
      count,
      difficulty,
      focus,
      instructions,
      qualityMode,
      diagramMode,
      generatorProfileId: generatorProfileId || null,
      reviewerProfileId: reviewed ? reviewerProfileId || null : null,
    };
    runner.start(params);
  }

  async function discard() {
    const outcome = await runner.discard();
    if (outcome === "discarded") onDiscarded();
    else if (outcome === "gone") onClose();
  }

  async function accept() {
    const mode = state.run?.qualityMode ?? qualityMode;
    const result = await runner.accept();
    if (result) onAccepted(result.accepted, mode);
  }

  /**
   * 待重放时（`locked`：网络中断、保留了键）关闭前先按键查一次（D-M3）——这个键可能已经在服务端
   * 跑完了。`useVariationRun.checkReplayBeforeClose` 处理了三种结果：候选已就绪 → 转去审阅；还在跑 →
   * 回到运行中（看门狗接管）；两种都返回 `true`，这里就不关闭。查不到 / 是终态 / 请求本身失败 → 返回
   * `false`，按原来的样子关闭（换新键 + `onClose`）。
   */
  async function closeAfterReplayCheck() {
    setCheckingReplay(true);
    try {
      const resumed = await runner.checkReplayBeforeClose();
      if (!resumed) {
        runner.reset();
        onClose();
      }
    } finally {
      setCheckingReplay(false);
    }
  }

  function requestClose() {
    if (busy) return;
    if (hasCandidates) {
      void discard();
      return;
    }
    if (locked) {
      void closeAfterReplayCheck();
      return;
    }
    runner.reset();
    onClose();
  }

  // Esc 用最新的 requestClose（它依赖每次渲染的状态），监听只挂一次。
  const closeRef = useRef(requestClose);
  useEffect(() => {
    closeRef.current = requestClose;
  });
  useEffect(() => {
    dialogRef.current?.focus();
    function onKeyDown(event: KeyboardEvent) {
      if (event.key === "Escape") closeRef.current();
    }
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  return (
    <div
      className="variation-dialog-backdrop"
      role="presentation"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) requestClose();
      }}
    >
      <section
        ref={dialogRef}
        className={`variation-dialog${hasCandidates ? " reviewing" : ""}`}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        tabIndex={-1}
      >
        <header>
          <span>
            <WandSparkles size={18} />
          </span>
          <div>
            <h2 id={titleId}>{hasCandidates ? "核对变式题候选" : "生成变式题"}</h2>
            <p>{hasCandidates ? "候选题尚未进入正式题库，请核对后选择采用" : "生成、校验、审校，再由老师决定是否入库"}</p>
          </div>
          <button type="button" aria-label="关闭" disabled={busy} onClick={requestClose}>
            <X size={16} />
          </button>
        </header>

        <div className="variation-source">
          <small>原题</small>
          <p>
            <MathText text={stripLeadingQuestionNumber(question.stem)} />
          </p>
        </div>

        {hasCandidates && state.run ? (
          <CandidateReview
            run={state.run}
            selected={state.selected}
            busy={state.phase === "accepting" || state.phase === "done" ? "accepting" : runner.discarding ? "discarding" : null}
            error={state.error?.message ?? runner.discardError}
            onToggle={runner.toggle}
            onAccept={() => void accept()}
            onDiscard={() => void discard()}
          />
        ) : (
          <>
            {running ? (
              <div className="variation-workflow-loading" aria-live="polite" data-stage={state.stage ?? ""}>
                <LoaderCircle size={28} className="spin" />
                <strong>{reviewed ? "正在生成并独立审校…" : "正在生成并校验…"}</strong>
                <ol>
                  {["命题 Agent 生成冗余候选", "规则检查结构、重复与格式", reviewed ? "审校 Agent 独立求解并修订" : "已选择快速模式"].map(
                    (label, index) => {
                      const status = stepClass(index, state.stage, !reviewed);
                      return (
                        <li key={index} className={status} aria-current={status === "active" ? "step" : undefined}>
                          <span>{status === "done" ? <Check size={10} /> : index + 1}</span>
                          {label}
                        </li>
                      );
                    },
                  )}
                </ol>
                <p>页面会保留本次请求标识；即使网络短暂中断，重试也不会重复生成。</p>
              </div>
            ) : (
              <div className="variation-form">
                <fieldset className="variation-quality wide">
                  <legend>质量模式</legend>
                  <button
                    type="button"
                    className={reviewed ? "active" : ""}
                    aria-pressed={reviewed}
                    disabled={locked}
                    onClick={() => setQualityMode("reviewed")}
                  >
                    <span>
                      <b>独立审校</b>
                      <em>推荐</em>
                    </span>
                    <small>生成 Agent 命题，另一个审校 Agent 独立求解并修订</small>
                  </button>
                  <button
                    type="button"
                    className={reviewed ? "" : "active"}
                    aria-pressed={!reviewed}
                    disabled={locked}
                    onClick={() => setQualityMode("quick")}
                  >
                    <span>
                      <b>快速生成</b>
                    </span>
                    <small>生成后只做结构、重复与格式规则校验</small>
                  </button>
                </fieldset>
                <label>
                  <span>难度</span>
                  <select name="difficulty" disabled={locked} value={difficulty} onChange={(event) => setDifficulty(event.target.value as VariationDifficulty)}>
                    {DIFFICULTY_OPTIONS.map((option) => (
                      <option key={option.value} value={option.value}>
                        {option.label}
                      </option>
                    ))}
                  </select>
                </label>
                <label>
                  <span>数量</span>
                  <select name="count" disabled={locked} value={count} onChange={(event) => setCount(Number(event.target.value))}>
                    <option value={1}>1 道</option>
                    <option value={2}>2 道</option>
                    <option value={3}>3 道</option>
                  </select>
                </label>
                <label className="wide">
                  <span>题图工具</span>
                  <select
                    name="diagramMode"
                    disabled={locked}
                    value={diagramMode}
                    onChange={(event) => setDiagramMode(event.target.value as VariationDiagramMode)}
                  >
                    <option value="auto">按需生成题图（推荐）</option>
                    <option value="never">无需题图，改写为纯文字题</option>
                  </select>
                  <small className="field-help">模型只能调用受控几何图元，软件会安全渲染并随题入库。</small>
                </label>
                <label className={reviewed ? undefined : "wide"}>
                  <span>命题模型</span>
                  <select
                    name="generatorProfileId"
                    disabled={locked}
                    value={generatorProfileId}
                    onChange={(event) => setGeneratorProfileId(event.target.value)}>
                    <option value="">默认模型</option>
                    {enabledProfiles.map((profile) => (
                      <option key={profile.id} value={profile.id}>
                        {profile.displayName}
                      </option>
                    ))}
                  </select>
                </label>
                {reviewed ? (
                  <label>
                    <span>审校模型（可选）</span>
                    <select
                      name="reviewerProfileId"
                      disabled={locked}
                      value={reviewerProfileId}
                      onChange={(event) => setReviewerProfileId(event.target.value)}>
                      <option value="">与命题模型相同，但使用独立上下文</option>
                      {enabledProfiles.map((profile) => (
                        <option key={profile.id} value={profile.id}>
                          {profile.displayName}
                        </option>
                      ))}
                    </select>
                  </label>
                ) : null}
                <label className="wide">
                  <span>希望重点改变什么（可选）</span>
                  <input
                    name="focus"
                    disabled={locked}
                    maxLength={120}
                    value={focus}
                    onChange={(event) => setFocus(event.target.value)}
                    placeholder="例如：改为实际生活情境，考查逆向思维"
                  />
                </label>
                <label className="wide">
                  <span>补充要求（可选）</span>
                  <textarea
                    name="instructions"
                    disabled={locked}
                    maxLength={500}
                    value={instructions}
                    onChange={(event) => setInstructions(event.target.value)}
                    placeholder="例如：数值保持为整数，解析写出关键步骤"
                  />
                </label>
              </div>
            )}

            {state.error ? (
              <p className="form-error" role="alert">
                {state.error.message}
              </p>
            ) : null}

            <footer>
              <p aria-live="polite">
                {checkingReplay
                  ? "正在确认本批是否已生成…"
                  : locked
                    ? "刚才的请求可能已经在服务端生成完毕；在这批结果被取回或确认丢失之前，参数保持锁定——点「重试」按原样重放，点「取消」会先去确认一次这批结果。"
                    : reviewed
                      ? "默认采用固定双 Agent 流程，避免自由对话带来的成本与不确定性。"
                      : "快速模式成本更低，建议老师更仔细核对答案。"}
              </p>
              <div>
                <button type="button" className="btn" disabled={busy} onClick={requestClose}>
                  取消
                </button>
                <button type="button" className="btn btn-primary" disabled={busy} onClick={submit}>
                  {locked ? <RotateCw size={14} /> : <WandSparkles size={14} />} {locked ? "重试" : "开始生成"}
                </button>
              </div>
            </footer>
          </>
        )}
      </section>
    </div>
  );
}
