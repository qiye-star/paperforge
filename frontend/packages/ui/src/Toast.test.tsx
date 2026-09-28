// @vitest-environment happy-dom
import { act } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { useToast } from "./Toast";
import { $body, clickEl, createUiMount, flushMotion, type UiMounted } from "./test-utils";

let view: UiMounted | null = null;
afterEach(async () => {
  await view?.unmount();
  view = null;
  vi.useRealTimers();
});

function Trigger({ text, kind }: { text: string; kind?: "done" | "notice" | "attention" }) {
  const toast = useToast();
  return <button className="t" onClick={() => toast({ text, kind })}>go</button>;
}

describe("Toast", () => {
  it("aria-live 区域里出现提示，4 秒后自动消失", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    view = createUiMount();
    await view.render(<Trigger text="已移动 3 道题" />);
    await clickEl(view.container.querySelector(".t"));
    const region = $body(".ui-toasts")!;
    expect(region.getAttribute("aria-live")).toBe("polite");
    expect(region.textContent).toContain("已移动 3 道题");
    await act(async () => { vi.advanceTimersByTime(4100); });
    await flushMotion();
    expect($body(".ui-toast")).toBeNull();
  });

  it("最多叠 3 条（挤掉最早的）；× 关闭", async () => {
    view = createUiMount();
    await view.render(
      <>
        <Trigger text="一" /><Trigger text="二" /><Trigger text="三" /><Trigger text="四" />
      </>,
    );
    for (const button of view.container.querySelectorAll(".t")) await clickEl(button);
    await flushMotion();
    const texts = [...document.querySelectorAll(".ui-toast-text")].map((el) => el.textContent);
    expect(texts).toEqual(["二", "三", "四"]);
    await clickEl(document.querySelector('.ui-toast button[aria-label="关闭提示"]'));
    await flushMotion();
    expect(document.querySelectorAll(".ui-toast")).toHaveLength(2);
  });

  it("鼠标停上去暂停计时", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    view = createUiMount();
    await view.render(<Trigger text="已保存第 3 题" />);
    await clickEl(view.container.querySelector(".t"));
    const card = $body(".ui-toast")!;
    await act(async () => { card.dispatchEvent(new MouseEvent("mouseover", { bubbles: true })); });
    await act(async () => { vi.advanceTimersByTime(6000); });
    expect($body(".ui-toast")).not.toBeNull();
  });
});
