// useFocusTrap.ts
import { useEffect, useRef, type RefObject } from "react";

const FOCUSABLE = [
  "a[href]", "button:not([disabled])", "input:not([disabled]):not([type='hidden'])",
  "select:not([disabled])", "textarea:not([disabled])", "[tabindex]:not([tabindex='-1'])",
].join(",");

export function focusableIn(root: HTMLElement): HTMLElement[] {
  return [...root.querySelectorAll<HTMLElement>(FOCUSABLE)].filter((element) => !element.closest("[hidden],[inert]"));
}

interface FocusTrapOptions {
  initialFocus?: RefObject<HTMLElement | null>;
  isTop: () => boolean;
}

/**
 * 打开（active 变 true）时把焦点放进容器：initialFocus 优先，否则第一个可聚焦元素，否则容器本身（需 tabIndex=-1）；
 * Tab / Shift+Tab 在容器里循环（上面还压着一层时不拦）；关闭或卸载时焦点回到打开前的元素（规格 4.8）。
 */
export function useFocusTrap(containerRef: RefObject<HTMLElement | null>, active: boolean, options: FocusTrapOptions): void {
  const optionsRef = useRef(options);
  useEffect(() => {
    optionsRef.current = options;
  });

  useEffect(() => {
    if (!active) return;
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const container = containerRef.current;
    const target = optionsRef.current.initialFocus?.current ?? (container ? focusableIn(container)[0] : undefined) ?? container;
    target?.focus({ preventScroll: true });

    function onKeyDown(event: KeyboardEvent) {
      const root = containerRef.current;
      if (event.key !== "Tab" || !root || !optionsRef.current.isTop()) return;
      const items = focusableIn(root);
      if (items.length === 0) {
        event.preventDefault();
        root.focus();
        return;
      }
      const first = items[0]!;
      const last = items[items.length - 1]!;
      const now = document.activeElement;
      if (event.shiftKey && (now === first || !root.contains(now))) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && (now === last || !root.contains(now))) {
        event.preventDefault();
        first.focus();
      }
    }

    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("keydown", onKeyDown);
      if (previous?.isConnected) previous.focus({ preventScroll: true });
    };
  }, [active, containerRef]);
}
