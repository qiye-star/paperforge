/**
 * 09c §6.3：页头右侧的队列按钮 + 弹出层。按钮：状态点（运行中藏青 + 2.4s 呼吸圈，暂停琥珀静止）+「队列运行中 / 队列已暂停」+「· 并发 N」。
 * 弹出层（role=dialog，点外面或 Esc 关闭）：标题 + **一个**切换键（运行中「暂停队列」、暂停时主色「继续队列」）、说明原样、
 * 分隔线下是 ConcurrencyPanel（由页面传入）、错误 p.error[role=alert] 原样。
 * data-queue-controls 挂在弹出层根上；切换键在运行中带 data-queue-pause、暂停时带 data-queue-resume。
 * paused 仍只读 GET /queue 的权威值（见 UploadPage 的说明），这里不持有开关状态。
 */
import { ChevronDown } from "lucide-react";
import { AnimatePresence, m } from "motion/react";
import { useEffect, useId, useRef, useState, type ReactNode } from "react";

import { dur, ease, exitTransition } from "@jianti/ui";

export interface QueuePopoverProps {
  paused: boolean;
  pauseReason: string | null;
  concurrency: number;
  onPause: () => void;
  onResume: () => void;
  pausePending: boolean;
  resumePending: boolean;
  error: string | null;
  controlsDisabled: boolean;
  /** 并发面板（页面组好的 <ConcurrencyPanel/>）。 */
  concurrencyPanel: ReactNode;
}

export function QueuePopover({
  paused,
  pauseReason,
  concurrency,
  onPause,
  onResume,
  pausePending,
  resumePending,
  error,
  controlsDisabled,
  concurrencyPanel,
}: QueuePopoverProps) {
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const popId = useId();

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: PointerEvent) => {
      if (!rootRef.current?.contains(event.target as Node)) setOpen(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setOpen(false);
        buttonRef.current?.focus();
      }
    };
    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [open]);

  const busy = pausePending || resumePending;
  const toggle = paused ? (
    <button type="button" className="btn btn-primary btn-sm" data-queue-resume disabled={controlsDisabled || busy} onClick={onResume}>
      {resumePending ? "继续中…" : "继续队列"}
    </button>
  ) : (
    <button type="button" className="btn btn-sm" data-queue-pause disabled={controlsDisabled || busy} onClick={onPause}>
      {pausePending ? "暂停中…" : "暂停队列"}
    </button>
  );

  return (
    <div ref={rootRef} className="queue-popover">
      <button
        ref={buttonRef}
        type="button"
        className={paused ? "queue-chip paused" : "queue-chip"}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-controls={open ? popId : undefined}
        onClick={() => setOpen((value) => !value)}
      >
        <i className="queue-chip-dot" aria-hidden="true" />
        {paused ? "队列已暂停" : "队列运行中"}
        <small>· 并发 {concurrency}</small>
        <ChevronDown size={14} aria-hidden="true" />
      </button>
      <AnimatePresence>
        {open ? (
          <m.div
            key="queue"
            id={popId}
            role="dialog"
            aria-label="识题队列"
            className="ui-pop queue-pop queue-controls"
            data-queue-controls
            initial={{ opacity: 0, scale: 0.97, y: -4 }}
            animate={{ opacity: 1, scale: 1, y: 0, transition: { duration: dur.d2, ease: ease.out } }}
            exit={{ opacity: 0, scale: 0.98, transition: exitTransition.fade }}
          >
            <div className="queue-pop-row">
              <strong>{paused ? "队列已暂停" : "队列运行中"}</strong>
              {toggle}
            </div>
            <p className="queue-controls-copy">
              {paused
                ? pauseReason
                  ? `暂停原因：${pauseReason}`
                  : "暂停期间不再取新任务，进行中的任务会走完。"
                : "暂停后不再取新任务；识别结果与题目都不会丢。"}
            </p>
            {error ? (
              <p className="error" role="alert">
                队列操作失败：{error}
              </p>
            ) : null}
            <hr />
            {concurrencyPanel}
          </m.div>
        ) : null}
      </AnimatePresence>
    </div>
  );
}
