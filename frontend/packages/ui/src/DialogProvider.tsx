/**
 * 09c §4.8：给原来 window.confirm / prompt 的调用点一对一替换用——`if (!window.confirm(x)) return;` 改成
 * `if (!(await confirm({ title, message: x, confirmLabel }))) return;`，文案原样搬。请求排队，一次只显示一个。
 */
import { createContext, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";

import { ConfirmDialog, PromptDialog } from "./Dialog";

export interface ConfirmOptions {
  title: string;
  message?: string;
  confirmLabel?: string;
  cancelLabel?: string;
  tone?: "primary" | "danger";
}

export interface PromptOptions {
  title: string;
  label: string;
  defaultValue?: string;
  placeholder?: string;
  maxLength?: number;
  validate?: (value: string) => string | null;
  confirmLabel?: string;
}

type Request =
  | { kind: "confirm"; id: number; options: ConfirmOptions; resolve: (ok: boolean) => void }
  | { kind: "prompt"; id: number; options: PromptOptions; resolve: (value: string | null) => void };

interface DialogApi {
  confirm: (options: ConfirmOptions) => Promise<boolean>;
  prompt: (options: PromptOptions) => Promise<string | null>;
}

const DialogContext = createContext<DialogApi | null>(null);

export function DialogProvider({ children }: { children: ReactNode }) {
  const [queue, setQueue] = useState<Request[]>([]);
  const pending = useRef<Request[]>([]);
  pending.current = queue;
  const nextId = useRef(1);

  const api = useMemo<DialogApi>(
    () => ({
      confirm: (options) =>
        new Promise<boolean>((resolve) => setQueue((list) => [...list, { kind: "confirm", id: nextId.current++, options, resolve }])),
      prompt: (options) =>
        new Promise<string | null>((resolve) => setQueue((list) => [...list, { kind: "prompt", id: nextId.current++, options, resolve }])),
    }),
    [],
  );

  // 卸载时把还没回答的请求都当作「取消」，调用方的 await 不会悬着。
  useEffect(
    () => () => {
      for (const request of pending.current) {
        if (request.kind === "confirm") request.resolve(false);
        else request.resolve(null);
      }
    },
    [],
  );

  const current = queue[0] ?? null;
  // 双击确认键：两次 click 在同一轮事件循环里先后触发，state 还没来得及重渲染，两次调用看到的都是
  // 同一个 `current`。不加这道守卫，两次 `setQueue(list => list.slice(1))` 会连续切掉队首两项——
  // 把下一个排队的请求也吞掉，调用方的 await 永远不会被回答。用请求自己的 id 记一下"已处理过谁"，
  // 同一个 id 的第二次调用直接短路；等真正的下一个请求成为 `current`（id 不同）时守卫自然放行。
  const settledId = useRef<number | null>(null);
  function settle(result: boolean | string | null) {
    if (!current) return;
    if (settledId.current === current.id) return;
    settledId.current = current.id;
    if (current.kind === "confirm") current.resolve(result === true);
    else current.resolve(typeof result === "string" ? result : null);
    setQueue((list) => list.slice(1));
  }

  const confirmOptions = current?.kind === "confirm" ? current.options : null;
  const promptOptions = current?.kind === "prompt" ? current.options : null;

  // 队列里连续两个同类请求之间，`open` 一直是 true、组件不会真的卸载重挂——但 ConfirmDialog /
  // PromptDialog 内部状态（焦点目标、PromptDialog 记的 value）是按"从 false 变 true"来重置的。
  // 用请求自己的 id 当 key：id 变了强制重挂，拿到干净的初始状态；真正关闭、回到空队列时沿用上一个
  // id 当 key，好让 Dialog 自己的退场动画能正常收尾，不被这里的重挂打断。
  const confirmKey = useRef<number | string>("confirm-empty");
  if (current?.kind === "confirm") confirmKey.current = current.id;
  const promptKey = useRef<number | string>("prompt-empty");
  if (current?.kind === "prompt") promptKey.current = current.id;

  return (
    <DialogContext.Provider value={api}>
      {children}
      <ConfirmDialog
        key={confirmKey.current}
        open={confirmOptions !== null}
        title={confirmOptions?.title ?? ""}
        message={confirmOptions?.message}
        confirmLabel={confirmOptions?.confirmLabel ?? "确定"}
        cancelLabel={confirmOptions?.cancelLabel}
        tone={confirmOptions?.tone}
        onConfirm={() => settle(true)}
        onCancel={() => settle(false)}
      />
      <PromptDialog
        key={promptKey.current}
        open={promptOptions !== null}
        title={promptOptions?.title ?? ""}
        label={promptOptions?.label ?? ""}
        defaultValue={promptOptions?.defaultValue}
        placeholder={promptOptions?.placeholder}
        maxLength={promptOptions?.maxLength}
        validate={promptOptions?.validate}
        confirmLabel={promptOptions?.confirmLabel ?? "确定"}
        onSubmit={(value) => settle(value)}
        onCancel={() => settle(null)}
      />
    </DialogContext.Provider>
  );
}

function useDialogApi(hook: string): DialogApi {
  const api = useContext(DialogContext);
  if (!api) throw new Error(`${hook} 需要外层的 <DialogProvider>（应用在 main.tsx 里包了 <UiProviders>；测试用 test-utils 的 createUiMount）`);
  return api;
}

export function useConfirm(): DialogApi["confirm"] {
  return useDialogApi("useConfirm").confirm;
}

export function usePrompt(): DialogApi["prompt"] {
  return useDialogApi("usePrompt").prompt;
}
