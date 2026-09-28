/**
 * 班级页左栏（docs/rebuild/13 Task 13，画板 J-Classes 的班级卡片）：在教 / 已归档切换 + 任教班级列表。
 * 纯展示：数据与选中都由 `ClassesPage` 注入（选中在地址栏 `?class=`，视图在 `?view=`）。
 */
import { EmptyState, SegmentedControl } from "@jianti/ui";
import type { ClassSummary } from "@jianti/api-client";

import { classMeta, type ClassView } from "./classesModel";

export interface ClassListProps {
  view: ClassView;
  counts: Record<ClassView, number>;
  classes: readonly ClassSummary[];
  selectedId: string | null;
  onView: (view: ClassView) => void;
  onSelect: (classId: string) => void;
  onCreate: () => void;
}

export function ClassList({ view, counts, classes, selectedId, onView, onSelect, onCreate }: ClassListProps) {
  return (
    <nav className="card class-list" aria-label="任教班级">
      <div className="class-list-head">
        <SegmentedControl<ClassView>
          id="class-view"
          ariaLabel="班级范围"
          size="sm"
          value={view}
          onChange={onView}
          options={[
            { value: "active", label: "在教", count: counts.active, data: { "data-class-view": "active" } },
            { value: "archived", label: "已归档", count: counts.archived, data: { "data-class-view": "archived" } },
          ]}
        />
      </div>
      {classes.length === 0 ? (
        view === "active" ? (
          <EmptyState
            className="class-list-empty"
            title="还没有任教的班级"
            description="新建一个班级，再把学生加进名单。"
            action={
              <button type="button" className="btn btn-small" onClick={onCreate}>
                新建班级
              </button>
            }
          />
        ) : (
          <EmptyState className="class-list-empty" title="没有已归档的班级" />
        )
      ) : (
        <ul className="class-list-items">
          {classes.map((item) => (
            <li key={item.id}>
              <button
                type="button"
                className="class-item"
                data-class-id={item.id}
                aria-current={item.id === selectedId ? "true" : undefined}
                onClick={() => onSelect(item.id)}
              >
                <b title={item.name}>{item.name}</b>
                <span>{classMeta(item)}</span>
              </button>
            </li>
          ))}
        </ul>
      )}
    </nav>
  );
}
