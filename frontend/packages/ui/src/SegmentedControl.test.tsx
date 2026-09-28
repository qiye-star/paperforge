// @vitest-environment happy-dom
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { SegmentedControl, type SegmentedOption } from "./SegmentedControl";
import { clickEl, createUiMount, keyOn, type UiMounted } from "./test-utils";

type Tab = "all" | "reviewing" | "failed";
const OPTIONS: SegmentedOption<Tab>[] = [
  { value: "all", label: "全部", count: 11, data: { "data-doc-tab": "all" } },
  { value: "reviewing", label: "待审核", count: 7, tone: "attention", data: { "data-doc-tab": "reviewing" } },
  { value: "failed", label: "失败", count: 0, hidden: true, data: { "data-doc-tab": "failed" } },
];

let view: UiMounted | null = null;
afterEach(async () => {
  await view?.unmount();
  view = null;
});

function Tabs({ onChange = vi.fn(), role }: { onChange?: (v: Tab) => void; role?: "tablist" | "radiogroup" }) {
  const [value, setValue] = useState<Tab>("all");
  return <SegmentedControl id="doc-tabs" ariaLabel="按状态筛选文档" value={value} role={role} options={OPTIONS} onChange={(v) => { setValue(v); onChange(v); }} />;
}

describe("SegmentedControl", () => {
  it("tablist 语义、计数、hidden 不渲染、data-* 挂在按钮上", async () => {
    view = createUiMount();
    await view.render(<Tabs />);
    const list = view.container.querySelector('[role="tablist"]')!;
    expect(list.getAttribute("aria-label")).toBe("按状态筛选文档");
    const tabs = [...list.querySelectorAll<HTMLButtonElement>('[role="tab"]')];
    expect(tabs.map((tab) => tab.dataset.docTab)).toEqual(["all", "reviewing"]);
    expect(tabs[0]!.getAttribute("aria-selected")).toBe("true");
    expect(tabs[1]!.querySelector(".ui-seg-count")?.textContent).toBe("7");
    expect(tabs[1]!.querySelector(".ui-seg-count")?.classList.contains("attention")).toBe(true);
  });

  it("点击切换；左右方向键切换并聚焦", async () => {
    const onChange = vi.fn();
    view = createUiMount();
    await view.render(<Tabs onChange={onChange} />);
    const tabs = () => [...view!.container.querySelectorAll<HTMLButtonElement>('[role="tab"]')];
    await clickEl(tabs()[1]);
    expect(onChange).toHaveBeenLastCalledWith("reviewing");
    expect(tabs()[1]!.classList.contains("active")).toBe(true);
    await keyOn(tabs()[1], "ArrowRight");
    expect(onChange).toHaveBeenLastCalledWith("all");
    expect(document.activeElement).toBe(tabs()[0]);
    await keyOn(tabs()[0], "ArrowLeft");
    expect(onChange).toHaveBeenLastCalledWith("reviewing");
  });

  it("radiogroup 用 role=radio + aria-checked；只有选中项可 Tab 到", async () => {
    view = createUiMount();
    await view.render(<Tabs role="radiogroup" />);
    const radios = [...view.container.querySelectorAll<HTMLButtonElement>('[role="radio"]')];
    expect(radios[0]!.getAttribute("aria-checked")).toBe("true");
    expect(radios[1]!.tabIndex).toBe(-1);
  });
});
