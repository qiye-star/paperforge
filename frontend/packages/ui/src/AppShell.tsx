import { educationStages, subjects, type EducationStage } from "@jianti/domain";
import { Check, ChevronDown } from "lucide-react";
import { Fragment, useEffect, useRef, useState, type ReactNode } from "react";
import { Link, useLocation } from "react-router";

import { AccountMenu, type AccountMenuProps } from "./AccountMenu";
import { BrandLockup } from "./Brand";
import { TEACHER_MODE_LABEL } from "./teacherMode";
import { EducationScopeProvider, useEducationScope } from "./useEducationScope";
import type { NavItem } from "./NavItem.types";

/**
 * 布局壳（docs/rebuild/09 第五节 → docs/rebuild/09b 第四节）：顶栏 + 白色分组侧栏。
 *
 * - 顶栏左侧：标志 + 字标（链到首页）、教学范围切换、只读的教学模式标签；右侧：账号菜单。
 * - 侧栏：纯文字导航，按 `NavItem.group` 分组（组里的项全被 `schoolOnly` 滤掉时组标题也不显示）；
 *   当前项用藏青浅底，不用左边框色条。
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

function AppShellChrome({ children, navItems, teacherMode, accountMenu, teacherContext = true }: AppShellProps) {
  const { pathname } = useLocation();
  const visible = navItems.filter((item) => !item.schoolOnly || teacherMode === "school");
  const groups = groupNavItems(visible);
  const isActive = (to: string) => {
    if (to === "/") return pathname === "/";
    // 「/papers」不能把「/papers/new」也点亮：更长的同前缀导航项优先
    if (!(pathname === to || pathname.startsWith(`${to}/`))) return false;
    return !visible.some((other) => other.to !== to && other.to.startsWith(`${to}/`) && (pathname === other.to || pathname.startsWith(`${other.to}/`)));
  };

  return (
    <div className="app-frame">
      <header className="app-header">
        <Link to="/" className="brand" aria-label="卷匠 · 首页">
          <BrandLockup markSize={28} />
        </Link>
        <span className="app-header-divider" aria-hidden="true" />
        {teacherContext && <EducationScopeSwitcher />}
        {teacherContext && TEACHER_MODE_LABEL[teacherMode] && <span className="app-header-mode">{TEACHER_MODE_LABEL[teacherMode]}</span>}
        <div className="app-header-end">
          <AccountMenu {...accountMenu} teacherMode={teacherMode} />
        </div>
      </header>
      <div className="app-body">
        <aside className="sidebar">
          <nav className="side-nav" aria-label="主导航">
            {groups.map((group, index) => (
              <Fragment key={group.label ?? `ungrouped-${index}`}>
                {group.label && <span className="nav-group-label">{group.label}</span>}
                {group.items.map(({ to, label }) => {
                  const active = isActive(to);
                  return (
                    <Link key={to} to={to} className={active ? "active" : ""} aria-current={active ? "page" : undefined}>
                      {label}
                    </Link>
                  );
                })}
              </Fragment>
            ))}
          </nav>
        </aside>
        <main className="app-main">{children}</main>
      </div>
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
