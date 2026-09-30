// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { highlightSet, RelationGraph, type RelationColumn, type RelationEdge } from "./RelationGraph";
import { clickEl, renderWithUi } from "./test-utils";

const columns: RelationColumn[] = [
  { key: "t", title: "教师", nodes: [
    { id: "t1", title: "王老师", tone: "blue" },
    { id: "t2", title: "李老师", tone: "blue" },
  ] },
  { key: "c", title: "班级", nodes: [
    { id: "c1", title: "一班", tone: "teal" },
    { id: "c2", title: "二班", tone: "teal" },
  ] },
  { key: "s", title: "学生", nodes: [
    { id: "s1", title: "甲", tone: "plum" },
    { id: "s2", title: "乙", tone: "plum" },
    { id: "s3", title: "丙", tone: "plum" },
  ] },
];
const edges: RelationEdge[] = [
  { from: "t1", to: "c1", label: "班主任" },
  { from: "t2", to: "c1" },
  { from: "t2", to: "c2" },
  { from: "c1", to: "s1" },
  { from: "c1", to: "s2" },
  { from: "c2", to: "s3" },
];
const order = columns.map((column) => column.nodes.map((node) => node.id));

describe("highlightSet", () => {
  it("选教师：其班级 → 这些班级的学生；不含另一位教师", () => {
    const hit = highlightSet(edges, order, "t1");
    expect([...hit.nodes].sort()).toEqual(["c1", "s1", "s2", "t1"]);
    expect([...hit.edges].sort()).toEqual([0, 3, 4]);
  });

  it("选学生：其班级 → 班级的所有教师；不含同班其他学生", () => {
    const hit = highlightSet(edges, order, "s1");
    expect([...hit.nodes].sort()).toEqual(["c1", "s1", "t1", "t2"]);
    expect([...hit.edges].sort()).toEqual([0, 1, 3]);
  });

  it("选班级：双向（教师 + 学生）", () => {
    const hit = highlightSet(edges, order, "c2");
    expect([...hit.nodes].sort()).toEqual(["c2", "s3", "t2"]);
  });

  it("边写反方向也一样；同列边、未知节点边被忽略", () => {
    const messy: RelationEdge[] = [{ from: "c1", to: "t1" }, { from: "t1", to: "t2" }, { from: "t1", to: "ghost" }];
    const hit = highlightSet(messy, order, "t1");
    expect([...hit.nodes].sort()).toEqual(["c1", "t1"]);
    expect([...hit.edges]).toEqual([0]);
  });

  it("未选中或选中未知 id → 空集合；孤立节点只含自己", () => {
    expect(highlightSet(edges, order, null).nodes.size).toBe(0);
    expect(highlightSet(edges, order, "nope").nodes.size).toBe(0);
    expect([...highlightSet([], order, "s3").nodes]).toEqual(["s3"]);
  });
});

let narrow = false;
beforeEach(() => {
  narrow = false;
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  vi.spyOn(window, "matchMedia").mockImplementation((query: string) => ({
    matches: query.includes("max-width") ? narrow : false,
    media: query,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
    addListener: () => undefined,
    removeListener: () => undefined,
    onchange: null,
    dispatchEvent: () => false,
  }) as MediaQueryList);
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const node = (root: ParentNode, id: string) => root.querySelector<HTMLElement>(`[data-rg-node="${id}"]`)!;

describe("RelationGraph", () => {
  it("点选教师：连通节点保留，其余带 is-dim；再点取消；aria-pressed 同步", async () => {
    const view = await renderWithUi(<RelationGraph columns={columns} edges={edges} />);
    expect(view.container.querySelectorAll(".is-dim")).toHaveLength(0);
    await clickEl(node(view.container, "t1"));
    expect(node(view.container, "t1").getAttribute("aria-pressed")).toBe("true");
    const dimmed = [...view.container.querySelectorAll<HTMLElement>(".ui-rg-node.is-dim")].map((el) => el.dataset.rgNode).sort();
    expect(dimmed).toEqual(["c2", "s3", "t2"]);
    await clickEl(node(view.container, "t1"));
    expect(view.container.querySelectorAll(".is-dim")).toHaveLength(0);
    await view.unmount();
  });

  it("受控：selectedId 决定高亮，点击只回调 onSelect", async () => {
    const onSelect = vi.fn();
    const view = await renderWithUi(<RelationGraph columns={columns} edges={edges} selectedId="s3" onSelect={onSelect} />);
    expect(node(view.container, "s3").getAttribute("aria-pressed")).toBe("true");
    expect(node(view.container, "t1").className).toContain("is-dim");
    await clickEl(node(view.container, "s1"));
    expect(onSelect).toHaveBeenCalledWith("s1");
    expect(node(view.container, "s3").getAttribute("aria-pressed")).toBe("true");
    await view.unmount();
  });

  it("宽屏渲染 SVG 边（jsdom 尺寸为 0 也有曲线）与中点标签；边随选中高亮/变暗", async () => {
    const view = await renderWithUi(<RelationGraph columns={columns} edges={edges} selectedId="t1" />);
    const paths = view.container.querySelectorAll("svg path.ui-rg-edge");
    expect(paths).toHaveLength(edges.length);
    expect(paths[0]!.getAttribute("d")).toMatch(/^M .* C /);
    expect(paths[0]!.classList.contains("is-on")).toBe(true);
    expect(paths[1]!.classList.contains("is-dim")).toBe(true);
    expect(view.container.querySelector("svg text")!.textContent).toBe("班主任");
    await view.unmount();
  });

  it("窄屏：分组列表、无 SVG、同样的选中语义", async () => {
    narrow = true;
    const view = await renderWithUi(<RelationGraph columns={columns} edges={edges} />);
    expect(view.container.querySelector("[data-rg-narrow]")).not.toBeNull();
    expect(view.container.querySelector("svg")).toBeNull();
    expect(view.container.querySelectorAll("section ul li")).toHaveLength(7);
    await clickEl(node(view.container, "s1"));
    const dimmed = [...view.container.querySelectorAll<HTMLElement>(".is-dim")].map((el) => el.dataset.rgNode).sort();
    expect(dimmed).toEqual(["c2", "s2", "s3"]);
    await view.unmount();
  });

  it("没有节点时显示 empty 插槽", async () => {
    const view = await renderWithUi(<RelationGraph columns={[]} edges={[]} empty={<p id="e">暂无关系</p>} />);
    expect(view.container.querySelector("#e")).not.toBeNull();
    expect(view.container.querySelector("svg")).toBeNull();
    await view.unmount();
  });
});
