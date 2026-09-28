// @vitest-environment happy-dom
import { describe, expect, it, vi } from "vitest";

import { Checkbox } from "./Checkbox";
import { clickEl, renderWithUi } from "./test-utils";

describe("Checkbox", () => {
  it("role=checkbox + aria-checked；点击回传取反的值", async () => {
    const onChange = vi.fn();
    const view = await renderWithUi(<Checkbox checked={false} onChange={onChange} ariaLabel="选择第 3 题" className="question-check" />);
    const box = view.container.querySelector<HTMLButtonElement>(".question-check")!;
    expect(box.getAttribute("role")).toBe("checkbox");
    expect(box.getAttribute("aria-checked")).toBe("false");
    expect(box.getAttribute("aria-label")).toBe("选择第 3 题");
    await clickEl(box);
    expect(onChange).toHaveBeenCalledWith(true);
    await view.render(<Checkbox checked onChange={onChange} ariaLabel="取消选择第 3 题" className="question-check" />);
    expect(box.getAttribute("aria-checked")).toBe("true");
    await clickEl(box);
    expect(onChange).toHaveBeenLastCalledWith(false);
    await view.unmount();
  });

  it("mixed 是横杠：aria-checked=mixed，点击回传 true", async () => {
    const onChange = vi.fn();
    const view = await renderWithUi(<Checkbox checked="mixed" onChange={onChange} label="选择当前页" />);
    const box = view.container.querySelector<HTMLButtonElement>('[role="checkbox"]')!;
    expect(box.getAttribute("aria-checked")).toBe("mixed");
    expect(box.textContent).toContain("选择当前页");
    await clickEl(box);
    expect(onChange).toHaveBeenCalledWith(true);
    await view.unmount();
  });

  it("disabled 时不回调", async () => {
    const onChange = vi.fn();
    const view = await renderWithUi(<Checkbox checked={false} onChange={onChange} ariaLabel="x" disabled />);
    await clickEl(view.container.querySelector('[role="checkbox"]'));
    expect(onChange).not.toHaveBeenCalled();
    await view.unmount();
  });
});
