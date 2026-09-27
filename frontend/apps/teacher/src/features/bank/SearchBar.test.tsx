// @vitest-environment happy-dom
/**
 * `SearchBar`（docs/rebuild/11 Task 14）的展示契约：纯 props-in / callbacks-out，不认识 URL。
 *
 * 覆盖：占位符、题型下拉（含 typeLabels 四项）、来源下拉的联合标签、「是否有答案」三态、
 * 标签条「全部 + #tag」、清除筛选按钮的显隐与回调、每个变更回调都传对了值。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { act } from "react";

import { SearchBar, type BankSourceDocumentOut, type SearchBarProps } from "./SearchBar";

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => {
    root.unmount();
  });
  container.remove();
});

function source(over: Partial<BankSourceDocumentOut> & { id: string }): BankSourceDocumentOut {
  return {
    name: "2021答案.pdf",
    year: null,
    examType: null,
    region: null,
    textbook: null,
    school: null,
    ...over,
  };
}

const SOURCE_FULL = source({
  id: "doc-1",
  name: "2021答案.pdf",
  year: 2021,
  region: "华东",
  textbook: "人教版",
  school: "一中",
  examType: "期中",
});
const SOURCE_BARE = source({ id: "doc-2", name: "2022试卷.pdf" });

function props(over: Partial<SearchBarProps> = {}): SearchBarProps {
  return {
    query: "",
    onQueryChange: vi.fn(),
    onTypeChange: vi.fn(),
    sources: [SOURCE_FULL, SOURCE_BARE],
    onSourceChange: vi.fn(),
    onAnswerStatusChange: vi.fn(),
    tags: ["期中", "函数"],
    onTagChange: vi.fn(),
    activeFilterCount: 0,
    onClear: vi.fn(),
    ...over,
  };
}

async function render(value: SearchBarProps): Promise<void> {
  await act(async () => {
    root.render(createElement(SearchBar, value));
  });
}

async function fireChange(element: Element | null, value: string): Promise<void> {
  if (!(element instanceof HTMLSelectElement) && !(element instanceof HTMLInputElement)) {
    throw new Error("fireChange: 不是 input/select");
  }
  const setter = Object.getOwnPropertyDescriptor(
    element instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype,
    "value",
  )!.set!;
  await act(async () => {
    setter.call(element, value);
    element.dispatchEvent(new Event(element instanceof HTMLSelectElement ? "change" : "input", { bubbles: true }));
  });
}

async function click(element: Element | null): Promise<void> {
  if (!element) throw new Error("click: 元素不存在");
  await act(async () => {
    (element as HTMLElement).click();
  });
}

describe("SearchBar", () => {
  it("占位符是「搜索题干、答案、知识点或来源」", async () => {
    await render(props());
    const input = container.querySelector<HTMLInputElement>(".search-box input")!;
    expect(input.placeholder).toBe("搜索题干、答案、知识点或来源");
  });

  it("题型下拉：全部 + typeLabels 四项，选中值回传 onTypeChange", async () => {
    const value = props();
    await render(value);
    const select = container.querySelectorAll<HTMLSelectElement>(".select-box select")[0]!;
    const options = Array.from(select.options).map((option) => option.textContent);
    expect(options).toEqual(["全部", "单选题", "多选题", "填空题", "解答题"]);

    await fireChange(select, "single");
    expect(value.onTypeChange).toHaveBeenCalledWith("single");
  });

  it("选回「全部」题型时传 undefined", async () => {
    const value = props({ type: "single" });
    await render(value);
    const select = container.querySelectorAll<HTMLSelectElement>(".select-box select")[0]!;
    expect(select.value).toBe("single");
    await fireChange(select, "__all__");
    expect(value.onTypeChange).toHaveBeenCalledWith(undefined);
  });

  it("来源下拉：按 [year, region, textbook, school, examType, name] 拼标签，选中回传 documentId", async () => {
    const value = props();
    await render(value);
    const select = container.querySelectorAll<HTMLSelectElement>(".select-box select")[1]!;
    const options = Array.from(select.options).map((option) => option.textContent);
    expect(options).toEqual(["全部来源", "2021 · 华东 · 人教版 · 一中 · 期中 · 2021答案.pdf", "2022试卷.pdf"]);

    await fireChange(select, "doc-1");
    expect(value.onSourceChange).toHaveBeenCalledWith("doc-1");
  });

  it("「是否有答案」三态：全部 / 有答案 / 无答案，默认全部", async () => {
    const value = props();
    await render(value);
    const select = container.querySelectorAll<HTMLSelectElement>(".select-box select")[2]!;
    expect(Array.from(select.options).map((option) => option.textContent)).toEqual(["全部", "有答案", "无答案"]);
    expect(select.value).toBe("__all__");

    await fireChange(select, "missing");
    expect(value.onAnswerStatusChange).toHaveBeenCalledWith("missing");
  });

  it("标签条：全部 + #tag，activeTag 决定谁高亮，点「全部」传 undefined", async () => {
    const value = props({ activeTag: "函数" });
    await render(value);
    const buttons = Array.from(container.querySelectorAll<HTMLButtonElement>(".tag-filters button"));
    expect(buttons.map((button) => button.textContent)).toEqual(["全部", "#期中", "#函数"]);
    expect(buttons[0]!.className).not.toContain("active");
    expect(buttons[2]!.className).toContain("active");

    await click(buttons[0]!);
    expect(value.onTagChange).toHaveBeenCalledWith(undefined);
    await click(buttons[1]!);
    expect(value.onTagChange).toHaveBeenCalledWith("期中");
  });

  it("activeFilterCount 为 0 时不显示清除按钮，非 0 时显示且点击触发 onClear", async () => {
    await render(props({ activeFilterCount: 0 }));
    expect(container.querySelector(".clear-filter")).toBeNull();

    const value = props({ activeFilterCount: 3 });
    await render(value);
    const clearButton = container.querySelector<HTMLButtonElement>(".clear-filter")!;
    expect(clearButton.textContent).toContain("3");
    await click(clearButton);
    expect(value.onClear).toHaveBeenCalledTimes(1);
  });

  it("清空搜索按钮只在有查询词时出现，点击回传空串", async () => {
    await render(props({ query: "" }));
    expect(container.querySelector(".search-box button")).toBeNull();

    const value = props({ query: "三角函数" });
    await render(value);
    await click(container.querySelector(".search-box button"));
    expect(value.onQueryChange).toHaveBeenCalledWith("");
  });

  it("输入搜索框逐字符回传 onQueryChange", async () => {
    const value = props();
    await render(value);
    await fireChange(container.querySelector(".search-box input"), "三角函数");
    expect(value.onQueryChange).toHaveBeenCalledWith("三角函数");
  });
});
