/**
 * 班级学生页 `/classes`（docs/rebuild/13 Task 13，画板 J-Classes，壳内路由）。
 *
 * 组件树：`PageHeader`（「班级学生」+ 任教班数 / 学生数 +「新建班级」）→ 两栏：左 `ClassList`（在教 / 已归档
 * `SegmentedControl` + 班级按钮）、右 `RosterPanel`（名单表 + 添加学生 / 关联账号对话框）；`CreateClassDialog` 挂在页上。
 *
 * - 地址栏存视图与选中：`?view=archived`、`?class={id}`；选中的班不在当前视图里时退回第一个班。
 * - 班级列表一次取全（`useClasses(true)`，含归档），在前端按 `archived` 分成两组——两个页签的计数都来自同一份数据。
 * - 外观一律 09c 组件与令牌；界面不写「AI」；朱红只给「需要老师处理」，这一页只有「移出班级」确认键用危险色（决策 46 例外）。
 */
import { useCallback, useMemo, useState } from "react";
import { useSearchParams } from "react-router";
import { Users } from "lucide-react";

import { useClasses, useCreateClass, type ClassCreateRequest } from "@jianti/api-client";
import { educationStages } from "@jianti/domain";
import { PageHeader, SkeletonRows, EmptyState, useEducationScope, useToast } from "@jianti/ui";

import { describeCreateClassError, describeLoadError } from "./classErrors";
import { ClassList } from "./ClassList";
import { classesInView, type ClassView } from "./classesModel";
import { CreateClassDialog } from "./CreateClassDialog";
import { RosterPanel } from "./RosterPanel";

import "./classes.css";

export interface ClassesPageProps {
  /** 测试注入「今天」，决定新建班级的默认学年。 */
  now?: Date;
}

export function ClassesPage({ now }: ClassesPageProps = {}) {
  const [searchParams, setSearchParams] = useSearchParams();
  const view: ClassView = searchParams.get("view") === "archived" ? "archived" : "active";
  const requestedId = searchParams.get("class");

  const classesQuery = useClasses(true);
  const createClass = useCreateClass();
  const toast = useToast();
  const scope = useEducationScope();

  const [createOpen, setCreateOpen] = useState(false);
  const [createError, setCreateError] = useState<string | null>(null);

  const all = useMemo(() => classesQuery.data ?? [], [classesQuery.data]);
  const visible = useMemo(() => classesInView(all, view), [all, view]);
  const counts = useMemo(
    () => ({ active: classesInView(all, "active").length, archived: classesInView(all, "archived").length }),
    [all],
  );
  const current = visible.find((item) => item.id === requestedId) ?? visible[0] ?? null;
  const activeStudents = useMemo(
    () => classesInView(all, "active").reduce((sum, item) => sum + item.studentCount, 0),
    [all],
  );

  const update = useCallback(
    (patch: { view?: ClassView; class?: string | null }) => {
      setSearchParams((previous) => {
        const next = new URLSearchParams(previous);
        if (patch.view !== undefined) {
          if (patch.view === "archived") next.set("view", "archived");
          else next.delete("view");
        }
        if (patch.class !== undefined) {
          if (patch.class) next.set("class", patch.class);
          else next.delete("class");
        }
        return next;
      });
    },
    [setSearchParams],
  );

  const defaultGrade = educationStages.find((stage) => stage.value === scope.stage)?.defaultGrade ?? "七年级";

  function openCreate() {
    setCreateError(null);
    setCreateOpen(true);
  }

  function submitCreate(body: ClassCreateRequest) {
    setCreateError(null);
    createClass.mutate(body, {
      onSuccess: (created) => {
        setCreateOpen(false);
        toast({ kind: "done", text: `已创建班级 ${created.name}` });
        update({ view: "active", class: created.id });
      },
      onError: (err) => setCreateError(describeCreateClassError(err)),
    });
  }

  return (
    <div className="page-shell classes-page">
      <PageHeader
        title="班级学生"
        icon={<Users size={20} strokeWidth={1.75} />}
        summary={
          classesQuery.data ? (
            <span className="classes-summary" aria-label="班级概况">
              <span>
                任教 <b>{counts.active}</b> 个班
              </span>
              <i className="sep" aria-hidden="true" />
              <span>
                共 <b>{activeStudents}</b> 名学生
              </span>
            </span>
          ) : null
        }
        actions={
          <button type="button" className="btn btn-primary" onClick={openCreate} data-create-class>
            新建班级
          </button>
        }
      />

      {classesQuery.isPending ? (
        <div className="card classes-status">
          <SkeletonRows rows={4} variant="doc" label="正在加载班级…" />
        </div>
      ) : classesQuery.isError ? (
        <div className="card classes-status" role="alert">
          <p>{describeLoadError(classesQuery.error)}</p>
          <button type="button" className="btn btn-small" onClick={() => void classesQuery.refetch()}>
            重试
          </button>
        </div>
      ) : (
        <div className="classes-columns">
          <ClassList
            view={view}
            counts={counts}
            classes={visible}
            selectedId={current?.id ?? null}
            onView={(next) => update({ view: next, class: null })}
            onSelect={(classId) => update({ class: classId })}
            onCreate={openCreate}
          />
          {current ? (
            <RosterPanel
              key={current.id}
              summary={current}
              onArchivedChange={(archived) => update({ view: archived ? "archived" : "active", class: current.id })}
            />
          ) : (
            <section className="card roster-panel" aria-label="学生名单">
              <EmptyState
                className="roster-empty"
                title={view === "active" ? "先新建一个班级" : "没有已归档的班级"}
                description={view === "active" ? "建好班级后，在这里管理学生名单与登录账号。" : undefined}
              />
            </section>
          )}
        </div>
      )}

      <CreateClassDialog
        open={createOpen}
        defaultGrade={defaultGrade}
        defaultSubject={scope.subject}
        pending={createClass.isPending}
        error={createError}
        now={now}
        onSubmit={submitCreate}
        onClose={() => setCreateOpen(false)}
      />
    </div>
  );
}
