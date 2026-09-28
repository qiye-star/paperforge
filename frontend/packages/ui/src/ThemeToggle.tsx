/**
 * 09c §4.14、§5.5：顶栏右侧的外观按钮（图标随偏好：太阳 / 月亮 / 显示器），菜单「浅色 / 深色 / 跟随系统」（勾在右边）
 * + 分隔线 + 开关「磨砂效果」。切换时若支持 View Transitions 且不减少动态效果，从按钮中心圆形展开 420ms；否则直接切。
 */
import { Check, Monitor, Moon, Sun } from "lucide-react";
import { AnimatePresence, m } from "motion/react";
import { useEffect, useRef, useState } from "react";

import { dur, ease, exitTransition } from "./motion";
import { resolveTheme, type ThemePref } from "./theme";
import { useTheme } from "./useTheme";

const PREF_LABEL: Record<ThemePref, string> = { light: "浅色", dark: "深色", system: "跟随系统" };
const PREFS: readonly ThemePref[] = ["light", "dark", "system"];

type TransitionDocument = Document & { startViewTransition?: (update: () => void) => { ready: Promise<void> } };

export function switchTheme(next: ThemePref, origin: HTMLElement | null, apply: (pref: ThemePref) => void): void {
  const doc = document as TransitionDocument;
  const reduce = typeof window.matchMedia === "function" && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  const changesColors = document.documentElement.dataset.theme !== resolveTheme(next);
  if (!doc.startViewTransition || reduce || !changesColors || !origin) {
    apply(next);
    return;
  }
  const rect = origin.getBoundingClientRect();
  const x = rect.left + rect.width / 2;
  const y = rect.top + rect.height / 2;
  const radius = Math.hypot(Math.max(x, window.innerWidth - x), Math.max(y, window.innerHeight - y));
  const transition = doc.startViewTransition(() => apply(next));
  transition.ready
    .then(() => {
      document.documentElement.animate(
        { clipPath: [`circle(0px at ${x}px ${y}px)`, `circle(${radius}px at ${x}px ${y}px)`] },
        { duration: 420, easing: "cubic-bezier(.2,.8,.2,1)", pseudoElement: "::view-transition-new(root)" },
      );
    })
    .catch(() => {
      // 被打断（连点）时浏览器会拒绝 ready，新状态已经生效，不用处理。
    });
}

export function ThemeToggle() {
  const { pref, glass, setPref, setGlass } = useTheme();
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);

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

  const Icon = pref === "light" ? Sun : pref === "dark" ? Moon : Monitor;

  return (
    <div ref={rootRef} className="ui-theme">
      <button
        ref={buttonRef}
        type="button"
        className="ui-theme-btn"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={`外观：${PREF_LABEL[pref]}`}
        title="外观"
        onClick={() => setOpen((value) => !value)}
      >
        <Icon size={18} strokeWidth={1.75} aria-hidden="true" />
      </button>
      <AnimatePresence>
        {open ? (
          <m.div
            key="menu"
            className="ui-pop ui-theme-pop"
            role="menu"
            aria-label="外观"
            initial={{ opacity: 0, scale: 0.97, y: -4 }}
            animate={{ opacity: 1, scale: 1, y: 0, transition: { duration: dur.d2, ease: ease.out } }}
            exit={{ opacity: 0, scale: 0.98, transition: exitTransition.fade }}
          >
            {PREFS.map((value) => (
              <button
                key={value}
                type="button"
                role="menuitemradio"
                aria-checked={pref === value}
                className="ui-menu-item"
                onClick={() => {
                  setOpen(false);
                  switchTheme(value, buttonRef.current, setPref);
                }}
              >
                <span>{PREF_LABEL[value]}</span>
                {pref === value ? <Check size={14} aria-hidden="true" /> : null}
              </button>
            ))}
            <div className="ui-menu-sep" role="separator" />
            <button type="button" role="menuitemcheckbox" aria-checked={glass} className="ui-menu-item ui-theme-glass" onClick={() => setGlass(!glass)}>
              <span>磨砂效果</span>
              <span className={glass ? "ui-switch on" : "ui-switch"} aria-hidden="true" />
            </button>
          </m.div>
        ) : null}
      </AnimatePresence>
    </div>
  );
}
