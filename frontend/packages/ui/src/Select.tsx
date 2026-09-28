/**
 * 09c §4.6（决策 51）：替代原生 <select> 的下拉。WAI-ARIA 列表框模式：按钮 aria-haspopup=listbox + aria-expanded +
 * aria-controls；列表 role=listbox + aria-activedescendant，焦点留在列表（或搜索框）上。
 *
 * - 列表挂到 body（避免被 overflow:hidden 截掉），position:fixed，宽度不小于按钮；下方放不下就向上开。
 * - 键盘：按钮上 Enter / Space / ↓ / ↑ 打开；列表里 ↑↓ 跳过禁用项、Home / End、首字跳转、Enter 选中、
 *   Esc 关闭并还焦点（并阻止冒泡，免得同时关掉外层对话框）、Tab 关闭并从按钮继续往后走。
 * - pill：「题型：全部」，值不等于 neutralValue（缺省第一项）时高亮。
 */
import { Check, ChevronDown, Search } from "lucide-react";
import { AnimatePresence, m } from "motion/react";
import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from "react";

import { dur, ease, exitTransition } from "./motion";
import { Portal } from "./Portal";

export interface SelectOption<T extends string = string> {
  value: T;
  label: string;
  sub?: string;
  count?: number;
  /** 圆点颜色的 CSS 变量名，如 "--c-blue"。 */
  dot?: string;
  disabled?: boolean;
  /** 组名：与上一项不同时在两组之间画细线并显示组名。 */
  group?: string;
  /** 只要一条分隔线、不要组名时用（如「未设置年级」）。 */
  separatorBefore?: boolean;
}

export interface SelectProps<T extends string = string> {
  value: T | null;
  onChange: (value: T) => void;
  options: readonly SelectOption<T>[];
  variant?: "field" | "pill" | "sm";
  /** pill 的前缀（「题型」→「题型：全部」）。 */
  label?: string;
  placeholder?: string;
  /** true 或搜索框占位文字：顶部显示搜索框。缺省时 8 项及以上自动显示。 */
  searchable?: boolean | string;
  ariaLabel?: string;
  id?: string;
  disabled?: boolean;
  /** 给还在用表单序列化的地方：渲染一个同名隐藏 input。 */
  name?: string;
  /** pill：等于这个值时视为「未筛选」、不高亮；缺省取第一项。 */
  neutralValue?: T | null;
  /** 外部标题的 id；按钮与列表都用 aria-labelledby 关联它。 */
  labelledBy?: string;
  className?: string;
  /** 挂到按钮上的 data-* 属性（如 { "data-asset-role-select": "" }），给测试与旧选择器用。 */
  data?: Record<string, string>;
}

const SEARCH_THRESHOLD = 8;
const ROW_HEIGHT = 34;

interface PopPosition {
  left: number;
  top?: number;
  bottom?: number;
  minWidth: number;
  up: boolean;
}

export function Select<T extends string = string>({
  value, onChange, options, variant = "field", label, placeholder = "请选择", searchable,
  ariaLabel, id, disabled = false, name, neutralValue, labelledBy, className, data,
}: SelectProps<T>) {
  const autoId = useId();
  const triggerId = id ?? `sel${autoId.replace(/:/g, "")}`;
  const listId = `${triggerId}-list`;
  const triggerRef = useRef<HTMLButtonElement>(null);
  const popRef = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const typeahead = useRef({ text: "", at: 0 });
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [activeIndex, setActiveIndex] = useState(-1);
  const [position, setPosition] = useState<PopPosition | null>(null);

  const showSearch = searchable === undefined ? options.length >= SEARCH_THRESHOLD : Boolean(searchable);
  const searchPlaceholder = typeof searchable === "string" ? searchable : "搜索";
  const selected = options.find((option) => option.value === value) ?? null;
  const neutral = neutralValue === undefined ? (options[0]?.value ?? null) : neutralValue;
  const highlighted = variant === "pill" && value !== null && value !== neutral;

  const filtered = useMemo(() => {
    const needle = query.trim().toLowerCase();
    if (!needle) return options;
    return options.filter((option) => option.label.toLowerCase().includes(needle) || (option.sub ?? "").toLowerCase().includes(needle));
  }, [options, query]);

  const place = useCallback(() => {
    const trigger = triggerRef.current;
    if (!trigger) return;
    const rect = trigger.getBoundingClientRect();
    const estimate = Math.min(filtered.length || 1, 9) * ROW_HEIGHT + (showSearch ? 44 : 0) + 14;
    const below = window.innerHeight - rect.bottom;
    const up = below < estimate + 8 && rect.top > below;
    const width = Math.max(rect.width, 180);
    setPosition({
      left: Math.max(8, Math.min(rect.left, window.innerWidth - 8 - width)),
      top: up ? undefined : rect.bottom + 4,
      bottom: up ? window.innerHeight - rect.top + 4 : undefined,
      minWidth: rect.width,
      up,
    });
  }, [filtered.length, showSearch]);

  function firstEnabled(list: readonly SelectOption<T>[]): number {
    return list.findIndex((option) => !option.disabled);
  }

  function openList() {
    if (disabled) return;
    setQuery("");
    const index = selected ? options.indexOf(selected) : firstEnabled(options);
    setActiveIndex(index);
    setOpen(true);
  }

  function close(returnFocus = true) {
    setOpen(false);
    if (returnFocus) triggerRef.current?.focus({ preventScroll: true });
  }

  function choose(option: SelectOption<T> | undefined) {
    if (!option || option.disabled) return;
    close();
    onChange(option.value);
  }

  useLayoutEffect(() => {
    if (open) place();
  }, [open, place]);

  // place 随 filtered.length / showSearch 变化（搜索时选项数变了）而重新创建；监听 effect 不该因此
  // 反复拆装（尤其是 resize/scroll 触发的重新定位——见下一个 effect），改用 ref 拿最新的 place。
  const placeRef = useRef(place);
  useEffect(() => {
    placeRef.current = place;
  });

  const focusedForOpen = useRef(false);

  // 关闭时清掉 position：一是让下一次打开不会先在旧坐标闪一下，二是把 focusedForOpen 复位，
  // 让下一次打开重新走一次「弹层落定后对焦」。
  useEffect(() => {
    if (open) return;
    setPosition(null);
    focusedForOpen.current = false;
  }, [open]);

  useEffect(() => {
    // position 由上面的 layout effect 异步落定（弹层挂到 body 的 portal，需等它真正挂载出搜索框 / 列表节点
    // 才能 focus 到），所以这里等 position 落定后再对准焦点一次；用 ref 闩住避免随后位置重算（resize/scroll）反复抢焦点。
    if (open && position && !focusedForOpen.current) {
      focusedForOpen.current = true;
      (showSearch ? searchRef.current : listRef.current)?.focus({ preventScroll: true });
    }
  }, [open, showSearch, position]);

  // 只在开合 / 是否带搜索框变化时挂拆监听——不依赖 position，否则每次 resize/scroll 重新定位都会
  // 触发这个 effect 的 cleanup + 重新订阅（拆装 pointerdown/resize/scroll 监听），白白浪费且有竞态风险。
  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node;
      if (popRef.current?.contains(target) || triggerRef.current?.contains(target)) return;
      setOpen(false);
    };
    const onReflow = () => placeRef.current();
    document.addEventListener("pointerdown", onPointerDown, true);
    window.addEventListener("resize", onReflow);
    window.addEventListener("scroll", onReflow, true);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown, true);
      window.removeEventListener("resize", onReflow);
      window.removeEventListener("scroll", onReflow, true);
    };
  }, [open, showSearch]);

  useEffect(() => {
    if (!open || activeIndex < 0) return;
    document.getElementById(`${listId}-${activeIndex}`)?.scrollIntoView?.({ block: "nearest" });
  }, [open, activeIndex, listId]);

  function step(from: number, delta: 1 | -1): number {
    const count = filtered.length;
    if (count === 0) return -1;
    for (let offset = 1; offset <= count; offset += 1) {
      const index = (((from + delta * offset) % count) + count) % count;
      if (!filtered[index]!.disabled) return index;
    }
    return from;
  }

  function onListKeyDown(event: ReactKeyboardEvent) {
    switch (event.key) {
      case "ArrowDown":
        event.preventDefault();
        setActiveIndex((index) => step(index, 1));
        return;
      case "ArrowUp":
        event.preventDefault();
        setActiveIndex((index) => step(index < 0 ? 0 : index, -1));
        return;
      case "Home":
        event.preventDefault();
        setActiveIndex(step(-1, 1));
        return;
      case "End":
        event.preventDefault();
        setActiveIndex(step(0, -1));
        return;
      case "Enter":
        event.preventDefault();
        choose(filtered[activeIndex]);
        return;
      case " ":
        if (showSearch) return;
        event.preventDefault();
        choose(filtered[activeIndex]);
        return;
      case "Escape":
        event.preventDefault();
        event.stopPropagation();
        close();
        return;
      case "Tab":
        // 不拦默认行为：先把焦点放回按钮，浏览器的 Tab 就从按钮继续往后走。
        setOpen(false);
        triggerRef.current?.focus({ preventScroll: true });
        return;
      default:
        if (showSearch || event.key.length !== 1 || event.ctrlKey || event.metaKey || event.altKey) return;
        {
          const now = Date.now();
          const state = typeahead.current;
          state.text = now - state.at < 600 ? state.text + event.key : event.key;
          state.at = now;
          const needle = state.text.toLowerCase();
          for (let offset = 1; offset <= filtered.length; offset += 1) {
            const index = (activeIndex + offset + filtered.length) % filtered.length;
            const option = filtered[index]!;
            if (!option.disabled && option.label.toLowerCase().startsWith(needle)) {
              setActiveIndex(index);
              break;
            }
          }
        }
    }
  }

  function onTriggerKeyDown(event: ReactKeyboardEvent) {
    if (event.key === "ArrowDown" || event.key === "ArrowUp" || event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      if (!open) openList();
    }
  }

  const activeId = activeIndex >= 0 && activeIndex < filtered.length ? `${listId}-${activeIndex}` : undefined;
  const classes = ["ui-select", `ui-select-${variant}`, className].filter(Boolean).join(" ");

  return (
    <span className={classes}>
      <button
        ref={triggerRef}
        id={triggerId}
        type="button"
        className={highlighted ? "ui-select-trigger active" : "ui-select-trigger"}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={open ? listId : undefined}
        aria-label={ariaLabel}
        aria-labelledby={!ariaLabel && labelledBy ? `${labelledBy} ${triggerId}` : undefined}
        disabled={disabled}
        onClick={() => (open ? close(false) : openList())}
        onKeyDown={onTriggerKeyDown}
        {...data}
      >
        {variant === "pill" && label ? <span className="ui-select-key">{label}</span> : null}
        {selected?.dot ? <i className="ui-select-dot" style={{ background: `var(${selected.dot})` }} aria-hidden="true" /> : null}
        {/* 窄栏里选中项会被省略号截断，悬停时用 title 看全（界面审计「被裁文字要有省略号 + title」）。 */}
        <span className={selected ? "ui-select-value" : "ui-select-value placeholder"} title={selected?.label ?? placeholder}>{selected?.label ?? placeholder}</span>
        <ChevronDown className="ui-select-chevron" size={14} aria-hidden="true" />
      </button>
      {name ? <input type="hidden" name={name} value={value ?? ""} /> : null}
      <Portal>
        <AnimatePresence>
          {open && position ? (
            <m.div
              ref={popRef}
              className={position.up ? "ui-pop ui-select-pop up" : "ui-pop ui-select-pop"}
              style={{ position: "fixed", left: position.left, top: position.top, bottom: position.bottom, minWidth: position.minWidth }}
              initial={{ opacity: 0, scale: 0.97, y: position.up ? 4 : -4 }}
              animate={{ opacity: 1, scale: 1, y: 0, transition: { duration: dur.d2, ease: ease.out } }}
              exit={{ opacity: 0, scale: 0.98, transition: exitTransition.fade }}
            >
              {showSearch ? (
                <label className="ui-select-search">
                  <Search size={14} aria-hidden="true" />
                  <input
                    ref={searchRef}
                    className="input"
                    value={query}
                    placeholder={searchPlaceholder}
                    aria-label={searchPlaceholder}
                    aria-controls={listId}
                    aria-activedescendant={activeId}
                    onChange={(event) => {
                      setQuery(event.target.value);
                      setActiveIndex(0);
                    }}
                    onKeyDown={onListKeyDown}
                  />
                </label>
              ) : null}
              <div
                ref={listRef}
                id={listId}
                role="listbox"
                tabIndex={-1}
                className="ui-select-list"
                aria-labelledby={labelledBy ?? triggerId}
                aria-activedescendant={activeId}
                onKeyDown={showSearch ? undefined : onListKeyDown}
              >
                {filtered.length === 0 ? <div className="ui-select-empty">没有匹配的选项</div> : null}
                {filtered.map((option, index) => {
                  const previous = index > 0 ? filtered[index - 1] : undefined;
                  const groupChanged = index > 0 && option.group !== previous?.group;
                  return (
                    <div key={option.value} role="presentation">
                      {groupChanged || (index > 0 && option.separatorBefore) ? <div className="ui-select-sep" role="presentation" /> : null}
                      {option.group && option.group !== previous?.group ? <div className="ui-select-group" role="presentation">{option.group}</div> : null}
                      <div
                        id={`${listId}-${index}`}
                        role="option"
                        aria-selected={option.value === value}
                        aria-disabled={option.disabled || undefined}
                        className={index === activeIndex ? "ui-select-opt active" : "ui-select-opt"}
                        onPointerMove={() => { if (!option.disabled) setActiveIndex(index); }}
                        onClick={() => choose(option)}
                      >
                        <Check className="ui-select-check" size={14} aria-hidden="true" />
                        <span className="ui-select-text">
                          <span className="ui-select-line">
                            {option.dot ? <i className="ui-select-dot" style={{ background: `var(${option.dot})` }} aria-hidden="true" /> : null}
                            <span className="ui-select-label">{option.label}</span>
                          </span>
                          {option.sub ? <small className="ui-select-sub">{option.sub}</small> : null}
                        </span>
                        {option.count !== undefined ? <span className="ui-select-count">{option.count}</span> : null}
                      </div>
                    </div>
                  );
                })}
              </div>
            </m.div>
          ) : null}
        </AnimatePresence>
      </Portal>
    </span>
  );
}
