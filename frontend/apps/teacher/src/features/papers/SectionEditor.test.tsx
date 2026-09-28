// @vitest-environment happy-dom
/**
 * 板块编辑（Task 12）：板块行「{heading} · N 题 · 共 Y 分」、展开编辑（标题 ≤ 40 字、接受题型至少一个、默认分步长 0.5）、
 * 删除（只剩一个时禁用）、添加、按预设重排（确认后）、保存为我的模板。纯 props-in / dispatch-out。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { flushMotion } from "@jianti/ui/test-utils";

import { buttonByText, click, createMount, typeInto, type Mounted } from "../settings/shared/domTestUtils";
import { makeSettings } from "./paperFixtures";
import type { PaperAction } from "./paperReducer";
import { SectionEditor } from "./SectionEditor";

let mounted: Mounted;
let dispatch: ReturnType<typeof vi.fn<(action: PaperAction) => void>>;
let onSaveAsTemplate: ReturnType<typeof vi.fn<() => void>>;

const sections = makeSettings().sections; // objective 客观题 [single, multiple, fill] 5 分；subjective 解答题 [answer] 10 分
const items = [
  { questionId: "a", sectionId: "objective", score: 5 },
  { questionId: "b", sectionId: "objective", score: 2.5 },
  { questionId: "c", sectionId: "subjective", score: 10 },
];

beforeEach(() => {
  mounted = createMount();
  dispatch = vi.fn<(action: PaperAction) => void>();
  onSaveAsTemplate = vi.fn<() => void>();
});

afterEach(async () => {
  await mounted.unmount();
});

async function renderEditor(over: { sections?: typeof sections } = {}) {
  await mounted.render(
    <SectionEditor sections={over.sections ?? sections} items={items} dispatch={dispatch} onSaveAsTemplate={onSaveAsTemplate} />,
  );
}

function sectionRow(index: number): HTMLElement {
  return mounted.container.querySelectorAll<HTMLElement>(".pb-section")[index]!;
}

describe("SectionEditor", () => {
  it("板块行显示序号标题、题数与合计分", async () => {
    await renderEditor();
    expect(sectionRow(0).querySelector(".pb-section-summary")?.textContent).toBe("一、客观题 · 2 题 · 共 7.5 分");
    expect(sectionRow(1).querySelector(".pb-section-summary")?.textContent).toBe("二、解答题 · 1 题 · 共 10 分");
  });

  it("编辑：改标题、改默认分；非法默认分不派发", async () => {
    await renderEditor();
    await click(buttonByText(sectionRow(0), "编辑"));
    const title = sectionRow(0).querySelector<HTMLInputElement>('input[aria-label="板块标题"]')!;
    expect(title.maxLength).toBe(40);
    await typeInto(title, "选择与填空");
    expect(dispatch).toHaveBeenCalledWith({ type: "updateSection", id: "objective", patch: { title: "选择与填空" } });

    dispatch.mockClear();
    await typeInto(title, "   ");
    expect(dispatch).not.toHaveBeenCalled();
    expect(title.getAttribute("aria-invalid")).toBe("true");

    const score = sectionRow(0).querySelector<HTMLInputElement>('input[aria-label="默认分值"]')!;
    expect(score.step).toBe("0.5");
    await typeInto(score, "3.3");
    expect(dispatch).not.toHaveBeenCalled();
    await typeInto(score, "3.5");
    expect(dispatch).toHaveBeenCalledWith({ type: "updateSection", id: "objective", patch: { defaultScore: 3.5 } });
  });

  it("接受题型：勾掉一个派发剩下的；只剩一个时它不能取消", async () => {
    await renderEditor();
    await click(buttonByText(sectionRow(0), "编辑"));
    const box = (label: string) =>
      [...sectionRow(0).querySelectorAll("label")].find((el) => el.textContent === label)!.querySelector("input")!;
    expect(box("单选题").checked).toBe(true);
    expect(box("解答题").checked).toBe(false);
    await click(box("多选题"));
    expect(dispatch).toHaveBeenCalledWith({
      type: "updateSection",
      id: "objective",
      patch: { acceptedTypes: ["single", "fill"] },
    });

    await click(buttonByText(sectionRow(1), "编辑"));
    const only = [...sectionRow(1).querySelectorAll("label")].find((el) => el.textContent === "解答题")!.querySelector("input")!;
    expect(only.checked).toBe(true);
    expect(only.disabled).toBe(true);
  });

  it("删除派发 removeSection；只剩一个板块时禁用", async () => {
    await renderEditor();
    await click(buttonByText(sectionRow(1), "删除"));
    expect(dispatch).toHaveBeenCalledWith({ type: "removeSection", id: "subjective" });

    await renderEditor({ sections: [sections[0]!] });
    expect(buttonByText(sectionRow(0), "删除")?.disabled).toBe(true);
  });

  it("添加板块；按预设重排确认后才派发；保存为我的模板", async () => {
    await renderEditor();
    await click(buttonByText(mounted.container, "添加板块"));
    expect(dispatch).toHaveBeenCalledWith({ type: "addSection" });

    dispatch.mockClear();
    await click(buttonByText(mounted.container, "按预设重排板块"));
    expect(dispatch).not.toHaveBeenCalled();
    const dialog = document.querySelector('[role="dialog"],[role="alertdialog"]')!;
    expect(dialog.textContent).toContain("按预设重排板块");
    await click(buttonByText(dialog, "重排"));
    expect(dispatch).toHaveBeenCalledWith({ type: "resetSectionsToPreset" });
    await flushMotion();
    expect(document.querySelector('[role="dialog"],[role="alertdialog"]')).toBeNull();

    await click(buttonByText(mounted.container, "保存为我的模板"));
    expect(onSaveAsTemplate).toHaveBeenCalled();
  });
});
