/**
 * 班级与学生（校管，docs/rebuild/14 §3.1~3.2）：班级列表（学年 / 年级 / 已归档 / 名称筛选）+ 新建班级 + 详情抽屉
 * （任教教师、名册、导入名册、账号关联）。校管的 `GET /classes` 返回本校全部班级。
 */
import { useMemo, useState } from "react";
import { GraduationCap, Plus, Search } from "lucide-react";

import { useClasses, useCreateClass, type ClassSummary } from "@jianti/api-client";
import { Checkbox, DataTable, PageHeader, Select, useToast, type DataTableColumn } from "@jianti/ui";

import { ClassDetailSheet } from "./ClassDetailSheet";
import { ClassFormDialog } from "./ClassFormDialog";
import { describeClassError, describeLoadError } from "./classErrors";
import { distinctValues, EMPTY_CLASS_FILTERS, filterClasses, type ClassFilters } from "./classesModel";
import "./classes.css";

export default function ClassesPage() {
  const toast = useToast();
  const [filters, setFilters] = useState<ClassFilters>(EMPTY_CLASS_FILTERS);
  const [includeArchived, setIncludeArchived] = useState(false);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [createError, setCreateError] = useState<string | null>(null);

  const query = useClasses(includeArchived);
  const createClass = useCreateClass();

  const all = useMemo(() => query.data ?? [], [query.data]);
  const rows = useMemo(() => filterClasses(all, filters), [all, filters]);
  const selected = useMemo(() => all.find((item) => item.id === selectedId) ?? null, [all, selectedId]);
  const yearOptions = useMemo(
    () => [{ value: "", label: "全部学年" }, ...distinctValues(all, "schoolYear").map((value) => ({ value, label: value }))],
    [all],
  );
  const gradeOptions = useMemo(
    () => [{ value: "", label: "全部年级" }, ...distinctValues(all, "grade").map((value) => ({ value, label: value }))],
    [all],
  );

  function submitCreate(body: Parameters<typeof createClass.mutate>[0]) {
    setCreateError(null);
    createClass.mutate(body, {
      onSuccess: (created) => {
        setCreating(false);
        toast({ kind: "done", text: `已创建 ${created.name}` });
        setSelectedId(created.id);
      },
      onError: (err) => setCreateError(describeClassError(err)),
    });
  }

  const columns: DataTableColumn<ClassSummary>[] = [
    {
      key: "name",
      header: "班级",
      render: (row) => (
        <span className="class-cell">
          <b>{row.name}</b>
          {row.archived ? <span className="pill">已归档</span> : null}
        </span>
      ),
    },
    { key: "grade", header: "年级", nowrap: true, accessor: (row) => row.grade },
    { key: "subject", header: "学科", nowrap: true, accessor: (row) => row.subject },
    { key: "year", header: "学年", nowrap: true, accessor: (row) => row.schoolYear },
    { key: "count", header: "学生数", align: "numeric", accessor: (row) => row.studentCount },
  ];

  const filtered = filters.schoolYear || filters.grade || filters.q.trim();

  return (
    <div className="classes-page">
      <PageHeader
        title="班级与学生"
        icon={<GraduationCap size={20} aria-hidden="true" />}
        summary={query.data ? `共 ${rows.length} 个班级` : undefined}
        actions={
          <button type="button" className="btn btn-primary" data-class-create onClick={() => { setCreateError(null); setCreating(true); }}>
            <Plus size={14} aria-hidden="true" /> 新建班级
          </button>
        }
      />

      <div className="classes-filters" role="search">
        <label className="roster-search">
          <Search size={14} aria-hidden="true" />
          <input
            aria-label="搜索班级"
            placeholder="搜索班级名称"
            value={filters.q}
            onChange={(event) => setFilters((current) => ({ ...current, q: event.target.value }))}
          />
        </label>
        <Select variant="pill" label="学年" ariaLabel="学年" value={filters.schoolYear} options={yearOptions} neutralValue="" onChange={(schoolYear) => setFilters((current) => ({ ...current, schoolYear }))} />
        <Select variant="pill" label="年级" ariaLabel="年级" value={filters.grade} options={gradeOptions} neutralValue="" onChange={(grade) => setFilters((current) => ({ ...current, grade }))} />
        <Checkbox checked={includeArchived} onChange={setIncludeArchived} label="显示已归档" />
      </div>

      {query.isError ? (
        <div className="card classes-status" role="alert">
          <p>{describeLoadError(query.error)}</p>
          <button type="button" className="btn btn-small" onClick={() => void query.refetch()}>重试</button>
        </div>
      ) : (
        <DataTable
          label="班级列表"
          columns={columns}
          rows={rows}
          rowKey={(row) => row.id}
          loading={query.isPending}
          loadingLabel="正在加载班级…"
          onRowClick={(row) => setSelectedId(row.id)}
          empty={
            filtered
              ? { title: "没有符合条件的班级", description: "换个筛选条件试试。" }
              : { title: "本校还没有班级", description: "点右上角「新建班级」创建第一个班级。" }
          }
        />
      )}

      <ClassDetailSheet summary={selected} onClose={() => setSelectedId(null)} />
      <ClassFormDialog
        open={creating}
        pending={createClass.isPending}
        error={createError}
        onCreate={submitCreate}
        onUpdate={() => undefined}
        onClose={() => setCreating(false)}
      />
    </div>
  );
}
