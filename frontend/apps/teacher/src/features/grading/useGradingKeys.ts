/**
 * 批改台键盘（照审核台 `ReviewPage` 的约定，docs/rebuild/10d §二.3）：
 *
 * - `J` / `K`（大小写都认）：下一份 / 上一份作答（到头不回绕）。
 * - `Enter`：采纳当前这一份的自动给分。
 * - 放行规则与审核台相同：输入框 / 多行文本 / 下拉 / 可编辑区里、模态层里、带修饰键、已被 `preventDefault`、
 *   IME 组字中一律不拦；`Enter` 另外不抢聚焦在按钮 / 链接 / 页签上的回车（那是浏览器的「点击」；作答卡片本身不是控件，焦点停在卡片上时回车就是采纳）；
 *   按住 Enter 的自动连发不算。
 */
import { useEffect, useRef } from "react";

const TYPING_TARGETS =
  "input, textarea, select, [contenteditable], [role='listbox'], [aria-haspopup='listbox'], [role='menu']";
const ENTER_OWNED_BY_CONTROL = "button, a[href], summary, [role='button'], [role='tab'], [role='radio'], [role='menuitem']";

export interface GradingKeysOptions {
  enabled: boolean;
  count: number;
  activeIndex: number;
  onMove: (index: number) => void;
  onAdopt: (index: number) => void;
}

export function useGradingKeys(options: GradingKeysOptions): void {
  const ref = useRef(options);
  useEffect(() => {
    ref.current = options;
  });

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      const current = ref.current;
      if (!current.enabled || current.count === 0) return;
      if (event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey || event.isComposing) {
        return;
      }
      const target = event.target instanceof Element ? event.target : null;
      if (target?.closest('[aria-modal="true"]')) return;
      if (target?.closest(TYPING_TARGETS)) return;

      const key = event.key;
      if (key === "j" || key === "J" || key === "k" || key === "K") {
        const delta = key === "j" || key === "J" ? 1 : -1;
        const next = current.activeIndex + delta;
        if (next < 0 || next >= current.count) return;
        event.preventDefault();
        current.onMove(next);
        return;
      }
      if (key === "Enter") {
        if (event.repeat) return;
        if (target?.closest(ENTER_OWNED_BY_CONTROL)) return;
        if (current.activeIndex < 0 || current.activeIndex >= current.count) return;
        event.preventDefault();
        current.onAdopt(current.activeIndex);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);
}
