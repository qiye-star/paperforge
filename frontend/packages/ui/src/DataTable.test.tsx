// @vitest-environment happy-dom
import { describe, expect, it, vi } from "vitest";

import { DataTable, Pager, type DataTableColumn } from "./DataTable";
import { clickEl, keyOn, renderWithUi } from "./test-utils";

interface Row { id: string; name: string; count: number }
const columns: DataTableColumn<Row>[] = [
  { key: "name", header: "名称", accessor: (row) => row.name },
  { key: "count", header: "数量", align: "numeric", render: (row) => `${row.count} 个` },
];
const rows: Row[] = [{ id: "a", name: "甲", count: 3 }, { id: "b", name: "乙", count: 12 }];

describe("DataTable", () => {
  it("渲染表头与行，numeric 列带对齐类", async () => {
    const view = await renderWithUi(<DataTable columns={columns} rows={rows} rowKey={(row) => row.id} label="示例" />);
    const table = view.container.querySelector("table.ui-table")!;
    expect(table.getAttribute("aria-label")).toBe("示例");
    expect([...table.querySelectorAll("th")].map((th) => th.textContent)).toEqual(["名称", "数量"]);
    expect(table.querySelectorAll("tbody tr")).toHaveLength(2);
    expect(table.querySelector("tbody tr:last-child td.is-numeric")?.textContent).toBe("12 个");
    expect(table.querySelector("th.is-numeric")).not.toBeNull();
    await view.unmount();
  });

  it("loading 显示骨架不显示表格；空数据显示 EmptyState", async () => {
    const loading = await renderWithUi(
      <DataTable columns={columns} rows={[]} rowKey={(row) => row.id} label="x" loading loadingLabel="读取中" skeletonRows={3} />,
    );
    expect(loading.container.querySelector("table")).toBeNull();
    expect(loading.container.querySelectorAll(".ui-skel-row")).toHaveLength(3);
    expect(loading.container.textContent).toContain("读取中");
    await loading.unmount();
    const empty = await renderWithUi(
      <DataTable columns={columns} rows={[]} rowKey={(row) => row.id} label="x" empty={{ title: "没有租户", description: "先创建一个" }} />,
    );
    expect(empty.container.querySelector("table")).toBeNull();
    expect(empty.container.textContent).toContain("没有租户");
    await empty.unmount();
  });

  it("stickyHeader / stale / maxHeight / 行点击", async () => {
    const onRowClick = vi.fn();
    const view = await renderWithUi(
      <DataTable columns={columns} rows={rows} rowKey={(row) => row.id} label="x" stickyHeader stale maxHeight="300px" onRowClick={onRowClick} />,
    );
    const wrap = view.container.querySelector<HTMLElement>(".ui-table-wrap")!;
    expect(wrap.classList.contains("is-sticky")).toBe(true);
    expect(wrap.classList.contains("is-stale")).toBe(true);
    expect(wrap.style.maxHeight).toBe("300px");
    await clickEl(view.container.querySelector("tbody tr"));
    expect(onRowClick).toHaveBeenCalledWith(rows[0]);
    await view.unmount();
  });
});

describe("DataTable 可点击行", () => {
  it("行可聚焦，聚焦时回车 / 空格触发；行内按钮与勾选的点击、按键不触发整行", async () => {
    const onRowClick = vi.fn();
    const inner = vi.fn();
    const withButton: DataTableColumn<Row>[] = [
      ...columns,
      { key: "act", header: "操作", render: (row) => <button type="button" data-act={row.id} onClick={inner}>去</button> },
      { key: "chk", header: "选", render: (row) => <span role="checkbox" aria-checked="false" tabIndex={0} data-chk={row.id} /> },
    ];
    const view = await renderWithUi(<DataTable columns={withButton} rows={rows} rowKey={(row) => row.id} label="x" onRowClick={onRowClick} />);
    const row = view.container.querySelector("tbody tr") as HTMLElement;
    expect(row.getAttribute("tabindex")).toBe("0");

    await keyOn(row, "Enter");
    await keyOn(row, " ");
    expect(onRowClick).toHaveBeenCalledTimes(2);
    expect(onRowClick).toHaveBeenLastCalledWith(rows[0]);

    onRowClick.mockClear();
    await clickEl(view.container.querySelector('[data-act="a"]'));
    await clickEl(view.container.querySelector('[data-chk="a"]'));
    await keyOn(view.container.querySelector('[data-act="a"]'), "Enter");
    expect(inner).toHaveBeenCalledTimes(1);
    expect(onRowClick).not.toHaveBeenCalled();

    await clickEl(view.container.querySelector("tbody tr td"));
    expect(onRowClick).toHaveBeenCalledTimes(1);
    await view.unmount();
  });

  it("没有 onRowClick 时行不可聚焦", async () => {
    const view = await renderWithUi(<DataTable columns={columns} rows={rows} rowKey={(row) => row.id} label="x" />);
    expect(view.container.querySelector("tbody tr")!.hasAttribute("tabindex")).toBe(false);
    await view.unmount();
  });
});

describe("Pager", () => {
  it("首页禁用上一页，翻页回调；disabled 全禁", async () => {
    const onPageChange = vi.fn();
    const view = await renderWithUi(<Pager page={1} pageCount={3} onPageChange={onPageChange} />);
    const [prev, next] = [...view.container.querySelectorAll("button")];
    expect(prev?.disabled).toBe(true);
    expect(view.container.textContent).toContain("第 1 / 3 页");
    await clickEl(next);
    expect(onPageChange).toHaveBeenCalledWith(2);
    await view.render(<Pager page={3} pageCount={3} onPageChange={onPageChange} />);
    expect(view.container.querySelectorAll("button")[1]?.disabled).toBe(true);
    await view.render(<Pager page={2} pageCount={0} onPageChange={onPageChange} disabled />);
    expect([...view.container.querySelectorAll("button")].every((b) => b.disabled)).toBe(true);
    await view.unmount();
  });
});
