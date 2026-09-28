import { educationStages, subjects, type EducationStage } from "@jianti/domain";
import { Check, ChevronDown, PanelLeftClose, PanelLeftOpen } from "lucide-react";
import { Fragment, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { m, useReducedMotion } from "motion/react";
import { Link, useLocation } from "react-router";

import { AccountMenu, type AccountMenuProps } from "./AccountMenu";
import { BrandLockup } from "./Brand";
import type { Hue } from "./categoryTones";
import { spring } from "./motion";
import { defaultHueFor } from "./shellHues";
import { readPref, writePref } from "./storage";
import { TEACHER_MODE_LABEL } from "./teacherMode";
import { ThemeToggle } from "./ThemeToggle";
import { EducationScopeProvider, useEducationScope } from "./useEducationScope";
import type { NavItem } from "./NavItem.types";

/**
 * 布局壳（docs/rebuild/09c 第五节）：磨砂顶栏 + 磨砂侧栏、导航图标、收起 / 悬停浮出、模块色与光斑、
 * 顶栏外观菜单。
 *
 * - 顶栏左侧：标志 + 字标（链到首页）、教学范围切换、只读的教学模式标签；右侧：外观按钮 + 账号菜单。
 * - 侧栏：图标 + 文字导航，按 `NavItem.group` 分组；可收起成 64px 图标条，收起时鼠标悬停 / 键盘焦点
 *   会「浮出」成完整宽度而不推挤主区；收起状态记在本机（`jianti.sidebar`）。
 * - `.app-frame[data-hue]` 决定模块色（`--mod` 等 CSS 变量）：应用级 `hue` prop 覆盖单个当前导航项
 *   的 `hue`，再覆盖按路由推断的默认值（`defaultHueFor`）。光斑层 `.ambient` 是 `.app-frame` 的第一个
 *   子元素，只做装饰，`aria-hidden`。
 * - `.app-main` 是唯一的滚动容器（`body` 不再滚动），顶栏 / 侧栏磨砂时内容滚过能透出。路径变化（换页）时
 *   把它滚回顶部；只改查询参数（题库筛选、`edit=`、翻页）时保持原位。
 * - 打印页、审核台这类整屏页面照旧注册成布局路由之外的兄弟路由，AppShell 不判断当前路径。
 *
 * `navItems` 是 prop——三个 app 各传各的列表，`ui` 不预设业务导航。`teacherMode` 只读：契约里没有
 * 切换端点（见 docs/rebuild/09 范围决策 3）。
 */
export interface AppShellProps {
  children: ReactNode;
  navItems: NavItem[];
  teacherMode: string;
  accountMenu: AccountMenuProps;
  /** 管理端、学生端传 `false`：不显示教学范围切换与教学模式标签（它们只对教师有意义）。默认 `true`。 */
  teacherContext?: boolean;
  /** 整个应用一个模块色（管理端 `slate`、学生端 `sky`）；教师端不传，按当前路由推。 */
  hue?: Hue;
}

export function AppShell(props: AppShellProps) {
  return (
    <EducationScopeProvider>
      <AppShellChrome {...props} />
    </EducationScopeProvider>
  );
}

interface NavGroup {
  label: string | null;
  items: NavItem[];
}

function groupNavItems(items: NavItem[]): NavGroup[] {
  const groups: NavGroup[] = [];
  for (const item of items) {
    const label = item.group ?? null;
    const last = groups[groups.length - 1];
    if (last && last.label === label) last.items.push(item);
    else groups.push({ label, items: [item] });
  }
  return groups;
}

const SIDEBAR_KEY = "jianti.sidebar";
const PEEK_DELAY = 220;
const PEEK_LEAVE = 160;

function AppShellChrome({ children, navItems, teacherMode, accountMenu, teacherContext = true, hue }: AppShellProps) {
  const { pathname } = useLocation();
  const visible = navItems.filter((item) => !item.schoolOnly || teacherMode === "school");
  const groups = groupNavItems(visible);
  const isActive = (to: string) => {
    if (to === "/") return pathname === "/";
    // 「/papers」不能把「/papers/new」也点亮：更长的同前缀导航项优先
    if (!(pathname === to || pathname.startsWith(`${to}/`))) return false;
    return !visible.some((other) => other.to !== to && other.to.startsWith(`${to}/`) && (pathname === other.to || pathname.startsWith(`${other.to}/`)));
  };
  const activeItem = visible.find((item) => isActive(item.to));
  const frameHue = hue ?? activeItem?.hue ?? defaultHueFor(activeItem?.to ?? pathname);

  const [collapsed, setCollapsed] = useState(() => readPref(SIDEBAR_KEY) === "collapsed");
  const [peek, setPeek] = useState(false);
  const peekTimer = useRef<number | null>(null);
  const reduce = useReducedMotion();

  // `.app-main` 接管了滚动，浏览器不会在换页时替它归零；只看 pathname，查询参数变化不动。
  const mainRef = useRef<HTMLElement>(null);
  const lastPathname = useRef(pathname);
  useLayoutEffect(() => {
    if (lastPathname.current === pathname) return;
    lastPathname.current = pathname;
    if (mainRef.current) mainRef.current.scrollTop = 0;
  }, [pathname]);

  function clearPeekTimer() {
    if (peekTimer.current !== null) window.clearTimeout(peekTimer.current);
    peekTimer.current = null;
  }
  function schedulePeek(next: boolean, delay: number) {
    clearPeekTimer();
    if (!collapsed) return;
    peekTimer.current = window.setTimeout(() => setPeek(next), delay);
  }
  useEffect(() => clearPeekTimer, []);

  function toggleSidebar() {
    clearPeekTimer();
    const next = peek ? false : !collapsed; // 浮出时点「固定侧栏」= 展开并固定
    setCollapsed(next);
    setPeek(false);
    writePref(SIDEBAR_KEY, next ? "collapsed" : "open");
  }

  const expanded = !collapsed || peek;
  const toggleLabel = peek ? "固定侧栏" : collapsed ? "展开侧栏" : "收起侧栏";
  const ToggleIcon = collapsed && !peek ? PanelLeftOpen : PanelLeftClose;

  return (
    <div className="app-frame" data-hue={frameHue} data-sidebar={collapsed ? "collapsed" : "open"}>
      <div className="ambient" aria-hidden="true">
        <i className="orb o1" />
        <i className="orb o2" />
        <i className="orb o3" />
      </div>
      <header className="app-header glass">
        <Link to="/" className="brand" aria-label="卷匠 · 首页">
          <BrandLockup markSize={28} />
        </Link>
        <span className="app-header-divider" aria-hidden="true" />
        {teacherContext && <EducationScopeSwitcher />}
        {teacherContext && TEACHER_MODE_LABEL[teacherMode] && <span className="app-header-mode">{TEACHER_MODE_LABEL[teacherMode]}</span>}
        <div className="app-header-end">
          <ThemeToggle />
          <AccountMenu {...accountMenu} teacherMode={teacherMode} />
        </div>
      </header>
      <m.aside
        className={["sidebar", collapsed ? "collapsed" : "", peek ? "peek" : ""].filter(Boolean).join(" ")}
        initial={false}
        animate={{ width: collapsed ? 64 : 208 }}
        transition={reduce ? { duration: 0 } : spring.gentle}
        onPointerEnter={() => schedulePeek(true, PEEK_DELAY)}
        onPointerLeave={() => schedulePeek(false, PEEK_LEAVE)}
        onFocus={() => { if (collapsed) { clearPeekTimer(); setPeek(true); } }}
        onBlur={(event) => { if (!event.currentTarget.contains(event.relatedTarget as Node | null)) schedulePeek(false, 0); }}
      >
        <m.div className="side-panel glass" initial={false} animate={{ width: expanded ? 208 : 64 }} transition={reduce ? { duration: 0 } : spring.gentle}>
          <nav className="side-nav" aria-label="主导航">
            {groups.map((group, index) => (
              <Fragment key={group.label ?? `ungrouped-${index}`}>
                {group.label ? <span className="nav-group-label"><span>{group.label}</span></span> : null}
                {group.items.map(({ to, label, icon: Icon }) => {
                  const active = isActive(to);
                  return (
                    <Link key={to} to={to} className={active ? "active" : ""} aria-current={active ? "page" : undefined} title={collapsed && !peek ? label : undefined}>
                      {active ? <m.span className="nav-ind" layoutId="nav-ind" transition={spring.snappy} aria-hidden="true" /> : null}
                      <Icon size={18} strokeWidth={1.75} aria-hidden="true" />
                      <span className="nav-label">{label}</span>
                    </Link>
                  );
                })}
              </Fragment>
            ))}
          </nav>
          <div className="side-foot">
            <button type="button" className="side-toggle" onClick={toggleSidebar} aria-label={toggleLabel}>
              <ToggleIcon size={18} strokeWidth={1.75} aria-hidden="true" />
              <span className="nav-label">{toggleLabel}</span>
            </button>
          </div>
        </m.div>
      </m.aside>
      <main ref={mainRef} className="app-main">{children}</main>
    </div>
  );
}

/** 顶栏里的「学段 · 学科」切换：功能与原侧栏版一致，面板改为向下展开。 */
function EducationScopeSwitcher() {
  const scope = useEducationScope();
  const [scopeOpen, setScopeOpen] = useState(false);
  const [subjectOpen, setSubjectOpen] = useState(false);
  const switcherRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!scopeOpen) return;
    const closeOnOutsideClick = (event: PointerEvent) => {
      if (!switcherRef.current?.contains(event.target as Node)) {
        setScopeOpen(false);
        setSubjectOpen(false);
      }
    };
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      if (subjectOpen) setSubjectOpen(false);
      else setScopeOpen(false);
    };
    document.addEventListener("pointerdown", closeOnOutsideClick);
    document.addEventListener("keydown", closeOnEscape);
    return () => {
      document.removeEventListener("pointerdown", closeOnOutsideClick);
      document.removeEventListener("keydown", closeOnEscape);
    };
  }, [scopeOpen, subjectOpen]);

  const stageLabel = educationStages.find((item) => item.value === scope.stage)?.label;

  return (
    <div ref={switcherRef} className={`education-switcher${scopeOpen ? " open" : ""}`}>
      <button
        type="button"
        className="scope-trigger"
        aria-expanded={scopeOpen}
        aria-controls="education-scope-settings"
        aria-label={`教学范围：${stageLabel} · ${scope.subject}`}
        onClick={() => { setScopeOpen((value) => !value); setSubjectOpen(false); }}
      >
        <span>{stageLabel} · {scope.subject}</span>
        <ChevronDown size={14} aria-hidden="true" />
      </button>
      {scopeOpen && (
        <div id="education-scope-settings" className="scope-settings">
          <div className="scope-field-heading"><span>学段</span><small>影响题库、导入与组卷范围</small></div>
          <div className="stage-switch" role="group" aria-label="学段">
            {educationStages.map((item) => (
              <button
                type="button"
                key={item.value}
                className={scope.stage === item.value ? "active" : ""}
                aria-pressed={scope.stage === item.value}
                onClick={() => scope.setStage(item.value as EducationStage)}
              >{item.label}</button>
            ))}
          </div>
          <div className={`subject-picker${subjectOpen ? " open" : ""}`}>
            <span id="subject-picker-label">学科</span>
            <button
              type="button"
              className="subject-trigger"
              aria-haspopup="listbox"
              aria-expanded={subjectOpen}
              aria-labelledby="subject-picker-label subject-current-value"
              onClick={() => setSubjectOpen((value) => !value)}
            >
              <strong id="subject-current-value">{scope.subject}</strong><ChevronDown size={14} aria-hidden="true" />
            </button>
            {subjectOpen && (
              <div className="subject-menu" role="listbox" aria-labelledby="subject-picker-label">
                {subjects.map((item) => (
                  <button
                    type="button"
                    role="option"
                    aria-selected={scope.subject === item}
                    key={item}
                    onClick={() => { scope.setSubject(item); setSubjectOpen(false); }}
                  ><span>{item}</span>{scope.subject === item && <Check size={13} aria-hidden="true" />}</button>
                ))}
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
