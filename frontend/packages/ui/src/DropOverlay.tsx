/**
 * 09c §4.12：整页拖放遮罩。只在拖的是文件时出现（dataTransfer.types 含 Files），盖住内容区（不盖顶栏和侧栏）；
 * 88px 圈题画一圈 + 「松手即可导入 N 份 PDF」+ 说明；拖出窗口或 Esc 消失。进行中（disabled）不出现。
 */
import { AnimatePresence, m } from "motion/react";
import { useEffect, useRef, useState } from "react";

import { LoopMark } from "./LoopMark";
import { dur, exitTransition } from "./motion";

export interface DropOverlayProps {
  onFiles: (files: File[], rejected: number) => void;
  /** 同 <input accept>：".pdf,application/pdf"。 */
  accept?: string;
  disabled?: boolean;
  title: (count: number) => string;
  hint?: string;
}

export function matchesAccept(file: File, accept: string): boolean {
  const name = file.name.toLowerCase();
  const type = file.type.toLowerCase();
  return accept.split(",").map((token) => token.trim().toLowerCase()).filter(Boolean).some((token) => {
    if (token.startsWith(".")) return name.endsWith(token);
    if (token.endsWith("/*")) return type.startsWith(token.slice(0, -1));
    return type === token;
  });
}

function carriesFiles(event: DragEvent): boolean {
  return Array.from(event.dataTransfer?.types ?? []).includes("Files");
}

export function DropOverlay({ onFiles, accept, disabled = false, title, hint }: DropOverlayProps) {
  const [count, setCount] = useState<number | null>(null);
  const depth = useRef(0);
  const onFilesRef = useRef(onFiles);
  useEffect(() => {
    onFilesRef.current = onFiles;
  });

  useEffect(() => {
    if (disabled) {
      depth.current = 0;
      setCount(null);
      return;
    }
    const hide = () => {
      depth.current = 0;
      setCount(null);
    };
    const onEnter = (event: DragEvent) => {
      if (!carriesFiles(event)) return;
      event.preventDefault();
      depth.current += 1;
      setCount(event.dataTransfer?.items?.length ?? 0);
    };
    const onOver = (event: DragEvent) => {
      if (!carriesFiles(event)) return;
      event.preventDefault();
      if (event.dataTransfer) event.dataTransfer.dropEffect = "copy";
    };
    const onLeave = (event: DragEvent) => {
      if (!carriesFiles(event)) return;
      depth.current = Math.max(0, depth.current - 1);
      if (depth.current === 0) setCount(null);
    };
    const onDrop = (event: DragEvent) => {
      if (!carriesFiles(event)) return;
      event.preventDefault();
      hide();
      const all = Array.from(event.dataTransfer?.files ?? []);
      const accepted = accept ? all.filter((file) => matchesAccept(file, accept)) : all;
      onFilesRef.current(accepted, all.length - accepted.length);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") hide();
    };
    window.addEventListener("dragenter", onEnter);
    window.addEventListener("dragover", onOver);
    window.addEventListener("dragleave", onLeave);
    window.addEventListener("drop", onDrop);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("dragenter", onEnter);
      window.removeEventListener("dragover", onOver);
      window.removeEventListener("dragleave", onLeave);
      window.removeEventListener("drop", onDrop);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [disabled, accept]);

  return (
    <AnimatePresence>
      {count !== null ? (
        <m.div
          key="drop"
          className="ui-drop"
          aria-live="polite"
          initial={{ opacity: 0 }}
          animate={{ opacity: 1, transition: { duration: dur.d2 } }}
          exit={{ opacity: 0, transition: exitTransition.fade }}
        >
          <div className="ui-drop-target" aria-hidden="true" />
          <div className="ui-drop-card">
            <LoopMark size={88} animated="once" bars />
            <b>{title(count)}</b>
            {hint ? <span>{hint}</span> : null}
          </div>
        </m.div>
      ) : null}
    </AnimatePresence>
  );
}
