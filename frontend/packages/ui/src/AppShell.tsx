import { educationStages, subjects, type EducationStage } from "@jianti/domain";
import { BookOpen, Check, ChevronDown, Settings2, Sparkles } from "lucide-react";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { Link, useLocation } from "react-router";

import { AccountMenu, type AccountMenuProps } from "./AccountMenu";
import { EducationScopeProvider, useEducationScope } from "./useEducationScope";
import type { NavItem } from "./NavItem.types";

/**
 * 侧栏布局壳，移植自旧 `components/AppShell.tsx`（docs/rebuild/09 第五节）。三处实质性改动：
 *
 * 1. `usePathname`/`useRouter`/`next/link` → React Router 的 `useLocation`/`Link`。
 * 2. **不再搬旧版打印页的正则自我绕开**（`/^\/papers\/[^/]+\/print$/` 之类的早退）——
 *    print/answer-sheet 这类裸页面改用布局路由：路由配置层面把它们注册成
 *    `<Route element={<AppShell/>}>` 之外的兄弟路由，AppShell 自己不再关心当前路径是不是
 *    打印页。本阶段没有真实打印页（12 阶段的范围），`/auth/callback`（及 admin 的 `/login`）
 *    就是这个"裸路由不带侧栏"模式的落地证明。
 * 3. 新增账号菜单（`<AccountMenu>`，旧系统完全没有账号体系）。
 *
 * `navItems` 从旧版硬编码的 `navigation` 数组变成 prop——三个 app 各传各的列表，
 * `ui` 不预设任何具体业务导航（旧文件里那份教师专属的工作台/题库/组卷/…数组现在活在
 * `apps/teacher/src/ShellLayout.tsx` 里）。
 *
 * `teacherMode` 是只读 prop：契约里没有 PATCH `/tenant/settings`，个人/学校模式切换本阶段
 * 没有对应的后端可调用，旧版两个切换按钮没有搬，只保留只读展示（侧栏footnote 文案 + 账号
 * 菜单里的状态 pill）——10 阶段补 PATCH 时在这里重新引入切换控件。
 */
export interface AppShellProps {
  children: ReactNode;
  navItems: NavItem[];
  teacherMode: string;
  accountMenu: AccountMenuProps;
}

export function AppShell(props: AppShellProps) {
  return (
    <EducationScopeProvider>
      <AppShellChrome {...props} />
    </EducationScopeProvider>
  );
}

function AppShellChrome({ children, navItems, teacherMode, accountMenu }: AppShellProps) {
  const location = useLocation();
  const pathname = location.pathname;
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

  return (
    <div className="app-frame">
      <aside className="sidebar">
        <Link to="/" className="brand">
          <span className="brand-mark"><BookOpen size={21} strokeWidth={2.2} /></span>
          <span><strong>卷匠</strong><small>教师出题工坊</small></span>
        </Link>

        <AccountMenu {...accountMenu} teacherMode={teacherMode} />

        <div ref={switcherRef} className={`education-switcher${scopeOpen ? " open" : ""}`} aria-label="教学范围">
          <button
            type="button"
            className="scope-trigger"
            aria-expanded={scopeOpen}
            aria-controls="education-scope-settings"
            onClick={() => { setScopeOpen((value) => !value); setSubjectOpen(false); }}
          >
            <span><small>教学范围</small><strong>{educationStages.find((item) => item.value === scope.stage)?.label} · {scope.subject}</strong></span>
            <i><Settings2 size={15} aria-hidden="true" /></i>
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

        <span className="nav-kicker">工作空间</span>
        <nav className="side-nav" aria-label="主导航">
          {navItems
            .filter((item) => !item.schoolOnly || teacherMode === "school")
            .map(({ to, label, icon: Icon }) => {
              const active = to === "/" ? pathname === "/" : pathname.startsWith(to);
              return (
                <Link key={to} to={to} className={active ? "active" : ""}>
                  <i><Icon size={18} /></i><span>{label}</span>
                </Link>
              );
            })}
        </nav>
        <div className="sidebar-footnote">
          <span><Sparkles size={15} /></span>
          <div>
            <strong>{teacherMode === "school" ? "教学闭环" : "从原卷到成卷"}</strong>
            <small>{teacherMode === "school" ? "出题、布置、批改、分析、补练" : "识别、审核、入库、组卷，一处完成"}</small>
          </div>
        </div>
      </aside>
      <main className="app-main">{children}</main>
    </div>
  );
}
