/**
 * 09c §4.10：右侧侧拉面板。左边缘 8px 拖动把手（role=separator，←/→ 每次 40px），宽度夹在
 * [minWidth, min(maxWidth, 视口宽 − 200 − offsetRight)]，storageKey 存在本机。进 spring.gentle 从 x = 宽度 滑入，出 200ms。
 * modal（默认）：遮罩 --scrim-soft、焦点锁、滚动锁、Esc 与点遮罩都交给 onClose（调用方决定要不要先问）。
 * modal=false（原卷对照叠在编辑面板左边）：没有遮罩与焦点锁；Esc 只在焦点在面板里时关闭它。它是开着的模态面板的「伙伴」
 * （`data-ui-sheet-companion`）：模态面板的 Tab 循环把它算进来，焦点在它里面时模态面板不响应 Esc。
 * 层级：遮罩在 zIndex − 2，给伙伴留出 zIndex − 1 这一层（在遮罩之上、在模态面板之下）。
 */
import { X } from "lucide-react";
import { AnimatePresence, m, useIsPresent, useReducedMotion } from "motion/react";
import { useEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type PointerEvent as ReactPointerEvent, type ReactNode, type RefObject } from "react";

import { useLayer } from "./layerStack";
import { exitTransition, spring } from "./motion";
import { Portal } from "./Portal";
import { readPref, writePref } from "./storage";
import { useFocusTrap } from "./useFocusTrap";
import { useScrollLock } from "./useScrollLock";

export interface SheetProps {
  open: boolean;
  onClose: () => void;
  side?: "right";
  width: number;
  minWidth?: number;
  maxWidth?: number;
  storageKey?: string;
  offsetRight?: number;
  resizable?: boolean;
  title?: string;
  ariaLabel?: string;
  /** 自定义头部（替代默认的「标题 + ×」）。 */
  header?: ReactNode;
  children: ReactNode;
  footer?: ReactNode;
  modal?: boolean;
  zIndex?: number;
  className?: string;
  initialFocus?: RefObject<HTMLElement | null>;
  onWidthChange?: (width: number) => void;
  /** 模态面板旁边开着非模态伙伴时传 true：不再标 aria-modal（否则读屏软件读不到伙伴）。遮罩与焦点锁照旧。 */
  hasCompanion?: boolean;
}

const COMPANION_SELECTOR = "[data-ui-sheet-companion]";

function companionSheets(): HTMLElement[] {
  return [...document.querySelectorAll<HTMLElement>(COMPANION_SELECTOR)];
}

interface Bounds {
  minWidth: number;
  maxWidth: number;
  viewport: number;
  offsetRight: number;
}

export function clampSheetWidth(value: number, { minWidth, maxWidth, viewport, offsetRight }: Bounds): number {
  const upper = Math.max(minWidth, Math.min(maxWidth, viewport - 200 - offsetRight));
  return Math.round(Math.min(Math.max(value, minWidth), upper));
}

const RESIZE_STEP = 40;

export function Sheet(props: SheetProps) {
  return (
    <Portal>
      <AnimatePresence>{props.open ? <SheetPanel key="sheet" {...props} /> : null}</AnimatePresence>
    </Portal>
  );
}

function SheetPanel({
  onClose, width, minWidth = 360, maxWidth = 1200, storageKey, offsetRight = 0, resizable = true,
  title, ariaLabel, header, children, footer, modal = true, zIndex = 48, className, initialFocus, onWidthChange, hasCompanion = false,
}: SheetProps) {
  const present = useIsPresent();
  const reduce = useReducedMotion();
  const panelRef = useRef<HTMLElement>(null);
  const isTop = useLayer(present && modal);
  useScrollLock(present && modal);
  useFocusTrap(panelRef, present && modal, { initialFocus, isTop, companions: companionSheets });

  const bounds = (): Bounds => ({ minWidth, maxWidth, viewport: window.innerWidth, offsetRight });
  const [panelWidth, setPanelWidth] = useState(() => {
    const stored = storageKey ? Number(readPref(storageKey)) : NaN;
    return clampSheetWidth(Number.isFinite(stored) && stored > 0 ? stored : width, bounds());
  });
  const widthRef = useRef(panelWidth);
  widthRef.current = panelWidth;

  const closeRef = useRef(onClose);
  const widthCallback = useRef(onWidthChange);
  useEffect(() => {
    closeRef.current = onClose;
    widthCallback.current = onWidthChange;
  });
  useEffect(() => {
    widthCallback.current?.(panelWidth);
  }, [panelWidth]);

  // 视口或 offsetRight 变了（旁边的面板被拖宽）就重新夹取。
  useEffect(() => {
    const reclamp = () => setPanelWidth((value) => clampSheetWidth(value, bounds()));
    reclamp();
    window.addEventListener("resize", reclamp);
    return () => window.removeEventListener("resize", reclamp);
  }, [offsetRight, minWidth, maxWidth]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (!present) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      const inside = panelRef.current?.contains(document.activeElement) ?? false;
      const inCompanion = document.activeElement instanceof Element && document.activeElement.closest(COMPANION_SELECTOR) !== null;
      if (modal ? isTop() && !inCompanion : inside) {
        event.preventDefault();
        closeRef.current();
      }
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [present, modal, isTop]);

  function persist(value: number) {
    if (storageKey) writePref(storageKey, String(value));
  }

  function resizeTo(value: number) {
    const next = clampSheetWidth(value, bounds());
    setPanelWidth(next);
    persist(next);
  }

  function onHandleKeyDown(event: ReactKeyboardEvent) {
    if (event.key === "ArrowLeft") {
      event.preventDefault();
      resizeTo(widthRef.current + RESIZE_STEP);
    } else if (event.key === "ArrowRight") {
      event.preventDefault();
      resizeTo(widthRef.current - RESIZE_STEP);
    }
  }

  function onHandlePointerDown(event: ReactPointerEvent<HTMLDivElement>) {
    event.preventDefault();
    const startX = event.clientX;
    const startWidth = widthRef.current;
    event.currentTarget.setPointerCapture?.(event.pointerId);
    document.documentElement.classList.add("ui-resizing");
    const onMove = (move: PointerEvent) => setPanelWidth(clampSheetWidth(startWidth + (startX - move.clientX), bounds()));
    const onUp = () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      document.documentElement.classList.remove("ui-resizing");
      persist(widthRef.current);
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
  }

  const upper = clampSheetWidth(Number.MAX_SAFE_INTEGER, bounds());
  const slide = reduce ? 0 : panelWidth + 24;

  return (
    <>
      {modal ? (
        <m.div
          className="ui-sheet-scrim"
          aria-hidden="true"
          style={{ zIndex: zIndex - 2, pointerEvents: present ? undefined : "none" }}
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0, transition: exitTransition.sheet }}
          onClick={() => closeRef.current()}
        />
      ) : null}
      <m.aside
        ref={panelRef}
        role="dialog"
        aria-modal={modal && !hasCompanion ? true : undefined}
        data-ui-sheet-companion={!modal && present ? "" : undefined}
        aria-label={ariaLabel ?? title}
        tabIndex={-1}
        className={["ui-sheet", className].filter(Boolean).join(" ")}
        style={{ width: panelWidth, right: offsetRight, zIndex }}
        initial={{ x: slide, opacity: reduce ? 0 : 1 }}
        animate={{ x: 0, opacity: 1, transition: reduce ? { duration: 0.1 } : spring.gentle }}
        exit={{ x: slide, opacity: reduce ? 0 : 1, transition: exitTransition.sheet }}
      >
        {resizable ? (
          <div
            className="ui-sheet-resize"
            role="separator"
            aria-orientation="vertical"
            aria-label="调整面板宽度"
            aria-valuenow={panelWidth}
            aria-valuemin={minWidth}
            aria-valuemax={upper}
            tabIndex={0}
            onPointerDown={onHandlePointerDown}
            onKeyDown={onHandleKeyDown}
          />
        ) : null}
        {header ?? (title ? (
          <header className="ui-sheet-head">
            <h2>{title}</h2>
            <button type="button" className="ui-icon-btn" aria-label="关闭" onClick={() => closeRef.current()}>
              <X size={16} aria-hidden="true" />
            </button>
          </header>
        ) : null)}
        <div className="ui-sheet-body">{children}</div>
        {footer ? <footer className="ui-sheet-foot">{footer}</footer> : null}
      </m.aside>
    </>
  );
}
