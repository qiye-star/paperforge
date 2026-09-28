// @vitest-environment happy-dom
/**
 * `SearchBar`（docs/rebuild/11 Task 14）的展示契约：纯 props-in / callbacks-out，不认识 URL。
 *
 * 覆盖：占位符、题型下拉（含 typeLabels 四项）、来源下拉的联合标签、「是否有答案」三态、
 * 标签条「全部 + #tag」、清除筛选按钮的显隐与回调、每个变更回调都传对了值。
 *
 * 挂载/点击/输入走共享的 `features/settings/shared/domTestUtils.ts`（同 `FolderTree.test.tsx`/
 * `TeacherProfileDialog.test.tsx` 的手法），不再本地重写一份 `createRoot`/`fireChange`。
 *
 * 09c：原生下拉换成 `Select`（pill），`chooseOption(select, value)` → `pickOption("题型" | "来源" | "年级" | "答案", 选项文字)`；
 * 「是否有答案」改名「答案」；知识点胶囊去掉「#」；新增年级下拉与 `/` 键聚焦。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createElement } from "react";

import { createUiMount, expectSelectValue, keyOn, openSelect, pickOption, readOptions, type UiMounted } from "@jianti/ui/test-utils";

import { click, typeInto } from "../settings/shared/domTestUtils";
import { UNSET } from "./bankFilters";
import { SearchBar, type BankSourceDocumentOut, type SearchBarProps } from "./SearchBar";

let mounted: UiMounted;

beforeEach(() => {
  mounted = createUiMount();
});

afterEach(async () => {
  await mounted.unmount();
  vi.restoreAllMocks();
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
  await mounted.render(createElement(SearchBar, value));
}

describe("SearchBar", () => {
  it("占位符是「搜索题干、答案、知识点或来源」", async () => {
    await render(props());
    const input = mounted.container.querySelector<HTMLInputElement>(".search-box input")!;
    expect(input.placeholder).toBe("搜索题干、答案、知识点或来源");
  });

  it("题型下拉：全部 + typeLabels 四项，选中值回传 onTypeChange", async () => {
    const value = props();
    await render(value);
    expect(await readOptions("题型")).toEqual(["全部", "单选题", "多选题", "填空题", "解答题"]);

    await pickOption("题型", "单选题");
    expect(value.onTypeChange).toHaveBeenCalledWith("single");
  });

  it("选回「全部」题型时传 undefined", async () => {
    const value = props({ type: "single" });
    await render(value);
    expectSelectValue("题型", "单选题");
    await pickOption("题型", "全部");
    expect(value.onTypeChange).toHaveBeenCalledWith(undefined);
  });

  it("来源下拉：主标题是文档名，副标题按 [year, region, textbook, school, examType] 拼，选中回传 documentId", async () => {
    const value = props();
    await render(value);
    expect(await readOptions("来源")).toEqual(["全部来源", "2021答案.pdf", "2022试卷.pdf"]);
    const list = await openSelect("来源");
    const subs = [...list.querySelectorAll('[role="option"]')].map((option) => option.querySelector(".ui-select-sub")?.textContent ?? null);
    expect(subs).toEqual([null, "2021 · 华东 · 人教版 · 一中 · 期中", null]);
    expect(list.closest(".ui-select-pop")?.querySelector(".ui-select-search input")).not.toBeNull();
    await keyOn(document.activeElement ?? list, "Escape");

    await pickOption("来源", "2021答案.pdf");
    expect(value.onSourceChange).toHaveBeenCalledWith("doc-1");
  });

  it("来源下拉：同名文档按服务端顺序补序号以便区分，名字唯一的不加；仍可搜索", async () => {
    const value = props({
      sources: [
        source({ id: "dup-a", name: "2021答案.pdf" }),
        SOURCE_BARE,
        source({ id: "dup-b", name: "2021答案.pdf" }),
        source({ id: "dup-c", name: "2021答案.pdf" }),
      ],
    });
    await render(value);
    expect(await readOptions("来源")).toEqual(["全部来源", "2021答案.pdf（1）", "2022试卷.pdf", "2021答案.pdf（2）", "2021答案.pdf（3）"]);
    const list = await openSelect("来源");
    expect(list.closest(".ui-select-pop")?.querySelector(".ui-select-search input")).not.toBeNull();
    await keyOn(document.activeElement ?? list, "Escape");

    await pickOption("来源", "2021答案.pdf（2）");
    expect(value.onSourceChange).toHaveBeenCalledWith("dup-b");
  });

  it("「答案」三态：全部 / 有答案 / 无答案，默认全部", async () => {
    const value = props();
    await render(value);
    expect(await readOptions("答案")).toEqual(["全部", "有答案", "无答案"]);
    expectSelectValue("答案", "全部");

    await pickOption("答案", "无答案");
    expect(value.onAnswerStatusChange).toHaveBeenCalledWith("missing");
  });

  it("年级下拉：全部 + 各年级（带数量），「未设置年级」在分隔线下、回传 UNSET", async () => {
    const value = props({
      grades: [
        { value: null, count: 2 },
        { value: "七年级", count: 5 },
        { value: "八年级", count: 3 },
      ],
      onGradeChange: vi.fn(),
    });
    await render(value);
    expect(await readOptions("年级")).toEqual(["全部", "七年级", "八年级", "未设置年级"]);
    const list = await openSelect("年级");
    const options = [...list.querySelectorAll('[role="option"]')];
    expect(options.map((option) => option.querySelector(".ui-select-count")?.textContent ?? null)).toEqual([null, "5", "3", "2"]);
    const unset = options[3]!;
    expect(unset.previousElementSibling?.classList.contains("ui-select-sep")).toBe(true);
    await keyOn(document.activeElement ?? list, "Escape");

    await pickOption("年级", "未设置年级");
    expect(value.onGradeChange).toHaveBeenCalledWith(UNSET);
    await render({ ...value, grade: "七年级" });
    expectSelectValue("年级", "七年级");
    await pickOption("年级", "全部");
    expect(value.onGradeChange).toHaveBeenLastCalledWith(undefined);
  });

  it("没传 onGradeChange 时不渲染年级下拉（组卷选题复用）", async () => {
    await render(props({ grades: [{ value: "七年级", count: 5 }] }));
    expect(mounted.container.querySelector(".grade-select")).toBeNull();
  });

  it("在页面上按 / 聚焦搜索框；焦点已在输入框里时不拦", async () => {
    await render(props());
    const input = mounted.container.querySelector<HTMLInputElement>(".search-box input")!;
    const other = document.createElement("input");
    document.body.appendChild(other);
    try {
      await keyOn(document.body, "/");
      expect(document.activeElement).toBe(input);

      other.focus();
      const event = new KeyboardEvent("keydown", { key: "/", bubbles: true, cancelable: true });
      other.dispatchEvent(event);
      expect(event.defaultPrevented).toBe(false);
      expect(document.activeElement).toBe(other);
    } finally {
      other.remove();
    }
  });

  it("标签条：全部 + 标签（不带 #），activeTag 决定谁高亮，点「全部」传 undefined", async () => {
    const value = props({ activeTag: "函数" });
    await render(value);
    const buttons = Array.from(mounted.container.querySelectorAll<HTMLButtonElement>(".tag-filters button"));
    expect(buttons.map((button) => button.textContent)).toEqual(["全部", "期中", "函数"]);
    expect(buttons[2]!.getAttribute("aria-pressed")).toBe("true");
    expect(buttons[0]!.className).not.toContain("active");
    expect(buttons[2]!.className).toContain("active");

    await click(buttons[0]!);
    expect(value.onTagChange).toHaveBeenCalledWith(undefined);
    await click(buttons[1]!);
    expect(value.onTagChange).toHaveBeenCalledWith("期中");
  });

  it("activeFilterCount 为 0 时不显示清除按钮，非 0 时显示且点击触发 onClear", async () => {
    await render(props({ activeFilterCount: 0 }));
    expect(mounted.container.querySelector(".clear-filter")).toBeNull();

    const value = props({ activeFilterCount: 3 });
    await render(value);
    const clearButton = mounted.container.querySelector<HTMLButtonElement>(".clear-filter")!;
    expect(clearButton.textContent).toContain("3");
    await click(clearButton);
    expect(value.onClear).toHaveBeenCalledTimes(1);
  });

  it("清空搜索按钮只在有查询词时出现，点击回传空串", async () => {
    await render(props({ query: "" }));
    expect(mounted.container.querySelector(".search-box button")).toBeNull();
    expect(mounted.container.querySelector(".search-box .kbd")?.textContent).toBe("/");

    const value = props({ query: "三角函数" });
    await render(value);
    await click(mounted.container.querySelector(".search-box button"));
    expect(value.onQueryChange).toHaveBeenCalledWith("");
  });

  it("输入搜索框逐字符回传 onQueryChange", async () => {
    const value = props();
    await render(value);
    await typeInto(mounted.container.querySelector(".search-box input"), "三角函数");
    expect(value.onQueryChange).toHaveBeenCalledWith("三角函数");
  });
});
