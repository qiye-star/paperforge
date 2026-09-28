/**
 * 作答草稿与自动保存（docs/rebuild/13 Task 17、§4.5）：
 * - 本地草稿以第一次拿到的 `useMySubmission` 的 `answer` 为种子（刷新后回填），之后以本地为准；
 * - `@jianti/domain` 的 `createAutosaveScheduler`：脏了才存、每 10 秒一次；输入框失焦、页面隐藏、离开页面时 `flush()`；
 * - 只把变了的题发给 `PUT /answers`（`diffDrafts`），发成功才记为已保存；
 * - 服务端回 `assignment_past_due` / `assignment_closed` / `resource_not_writable` → 页面切只读（按 `error.code`）。
 *
 * 调度器在 effect 里建、卸载时 dispose（StrictMode 的模拟卸载会重建一个，不复用已 dispose 的）。
 */
import { ApiError, saveMyAnswers, type MySubmission } from "@jianti/api-client";
import { createAutosaveScheduler, diffDrafts, type AutosaveScheduler, type DraftAnswer } from "@jianti/domain";
import { useCallback, useEffect, useRef, useState } from "react";

import { seedDraft, structuredAllowed, toDraftAnswer, type LocalDraft } from "./answerModel";

/** 草稿自动保存间隔（全局约束：10 秒）。 */
export const AUTOSAVE_INTERVAL_MS = 10_000;

export const READONLY_CODES = ["assignment_past_due", "assignment_closed", "resource_not_writable"] as const;
export type ReadonlyCode = (typeof READONLY_CODES)[number];

export function readonlyCodeOf(error: unknown): ReadonlyCode | null {
  if (error instanceof ApiError && (READONLY_CODES as readonly string[]).includes(error.code)) {
    return error.code as ReadonlyCode;
  }
  return null;
}

export type SaveState =
  | { kind: "idle" }
  | { kind: "saving" }
  | { kind: "saved"; at: Date }
  | { kind: "failed" };

export interface AnswerDraftApi {
  drafts: ReadonlyMap<string, LocalDraft>;
  update: (questionId: string, next: LocalDraft) => void;
  flush: () => Promise<void>;
  saveState: SaveState;
}

export function useAnswerDraft(options: {
  submission: MySubmission;
  readonly: boolean;
  onReadonly: (code: ReadonlyCode) => void;
}): AnswerDraftApi {
  const { submission, readonly, onReadonly } = options;
  const submissionId = submission.id;
  const [drafts, setDrafts] = useState<Map<string, LocalDraft>>(() => seedAll(submission));
  const [saveState, setSaveState] = useState<SaveState>({ kind: "idle" });
  const draftsRef = useRef(drafts);
  const savedRef = useRef<Map<string, DraftAnswer>>(toServerMap(submission, drafts));
  const schedulerRef = useRef<AutosaveScheduler | null>(null);
  const submissionRef = useRef(submission);
  const onReadonlyRef = useRef(onReadonly);
  useEffect(() => {
    submissionRef.current = submission;
    onReadonlyRef.current = onReadonly;
  });

  useEffect(() => {
    const save = async () => {
      const current = submissionRef.current;
      if (!structuredAllowed(current.answerMode)) return;
      const changed = diffDrafts(savedRef.current, toServerMap(current, draftsRef.current));
      if (changed.length === 0) return;
      setSaveState({ kind: "saving" });
      try {
        const result = await saveMyAnswers(submissionId, { answers: changed });
        for (const draft of changed) savedRef.current.set(draft.questionId, draft);
        setSaveState({ kind: "saved", at: new Date(result.savedAt) });
      } catch (error) {
        const code = readonlyCodeOf(error);
        if (code) onReadonlyRef.current(code);
        setSaveState({ kind: "failed" });
        throw error;
      }
    };
    const scheduler = createAutosaveScheduler({
      intervalMs: AUTOSAVE_INTERVAL_MS,
      save,
      setTimer: (fn, ms) => window.setTimeout(fn, ms),
      clearTimer: (handle) => window.clearTimeout(handle as number),
    });
    schedulerRef.current = scheduler;
    const flushQuietly = () => {
      void scheduler.flush().catch(() => undefined);
    };
    const onVisibility = () => {
      if (document.visibilityState === "hidden") flushQuietly();
    };
    window.addEventListener("pagehide", flushQuietly);
    window.addEventListener("blur", flushQuietly);
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      window.removeEventListener("pagehide", flushQuietly);
      window.removeEventListener("blur", flushQuietly);
      document.removeEventListener("visibilitychange", onVisibility);
      // 离开页面（站内跳转）：最后存一次，再停掉调度。
      flushQuietly();
      scheduler.dispose();
      if (schedulerRef.current === scheduler) schedulerRef.current = null;
    };
  }, [submissionId]);

  const update = useCallback(
    (questionId: string, next: LocalDraft) => {
      if (readonly) return;
      const map = new Map(draftsRef.current);
      map.set(questionId, next);
      draftsRef.current = map;
      setDrafts(map);
      schedulerRef.current?.markDirty();
    },
    [readonly],
  );

  const flush = useCallback(async () => {
    const scheduler = schedulerRef.current;
    if (scheduler) await scheduler.flush();
  }, []);

  return { drafts, update, flush, saveState };
}

function seedAll(submission: MySubmission): Map<string, LocalDraft> {
  return new Map(submission.items.map((item) => [item.questionId, seedDraft(item)]));
}

function toServerMap(submission: MySubmission, drafts: ReadonlyMap<string, LocalDraft>): Map<string, DraftAnswer> {
  const map = new Map<string, DraftAnswer>();
  for (const item of submission.items) {
    const draft = drafts.get(item.questionId);
    if (draft) map.set(item.questionId, toDraftAnswer(item, draft));
  }
  return map;
}
