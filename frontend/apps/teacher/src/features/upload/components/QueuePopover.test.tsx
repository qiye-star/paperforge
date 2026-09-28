// @vitest-environment happy-dom
/**
 * 队列暂停 / 继续（docs/rebuild/10 §1.4）——09c §6.3 起控件从 `QueueView` 顶部挪进页头的 `QueuePopover`。
 * 前三条是从 `QueueView.test.tsx`「队列暂停 / 继续」一组原样搬来的：每条先点开 `.queue-chip`；原来
 * 「两个按钮一个可点一个置灰」改成「同一时刻只有一个切换键：运行中 [data-queue-pause]、暂停时 [data-queue-resume]」。
 * 文案断言原样。后两条是弹出层自己的行为（按钮文字、点外面 / Esc 关闭）。
 */
import { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { clickEl, createUiMount, flushMotion, keyOn, type UiMounted } from "@jianti/ui/test-utils";

import { QueuePopover, type QueuePopoverProps } from "./QueuePopover";

let mounted: UiMounted;

beforeEach(() => {
  mounted = createUiMount();
});

afterEach(async () => {
  await mounted.unmount();
  vi.clearAllMocks();
});

async function renderPopover(over: Partial<QueuePopoverProps> = {}): Promise<void> {
  await mounted.render(
    <QueuePopover
      paused={false}
      pauseReason={null}
      concurrency={2}
      onPause={() => {}}
      onResume={() => {}}
      pausePending={false}
      resumePending={false}
      error={null}
      controlsDisabled={false}
      concurrencyPanel={<div>并发面板</div>}
      {...over}
    />,
  );
}

const container = () => mounted.container;

async function openPopover(): Promise<void> {
  await clickEl(container().querySelector(".queue-chip"));
}

describe("队列暂停 / 继续", () => {
  it("运行中：只有「暂停队列」可点，点了只回调", async () => {
    const onPause = vi.fn();
    const onResume = vi.fn();
    await renderPopover({ paused: false, onPause, onResume });
    await openPopover();

    expect(container().querySelector("[data-queue-controls]")).not.toBeNull();
    expect(container().textContent).toContain("队列运行中");
    expect(container().textContent).toContain("暂停后不再取新任务；识别结果与题目都不会丢。");
    const pause = container().querySelector<HTMLButtonElement>("[data-queue-pause]")!;
    expect(pause.textContent).toBe("暂停队列");
    expect(pause.disabled).toBe(false);
    expect(container().querySelector("[data-queue-resume]")).toBeNull();

    await clickEl(pause);
    expect(onPause).toHaveBeenCalledTimes(1);
    expect(onResume).not.toHaveBeenCalled();
  });

  it("已暂停：切换键换成主色「继续队列」，并显示暂停原因", async () => {
    const onPause = vi.fn();
    const onResume = vi.fn();
    await renderPopover({ paused: true, pauseReason: "教师手动暂停", onPause, onResume });
    await openPopover();

    expect(container().textContent).toContain("队列已暂停");
    expect(container().textContent).toContain("暂停原因：教师手动暂停");
    expect(container().querySelector("[data-queue-pause]")).toBeNull();
    const resume = container().querySelector<HTMLButtonElement>("[data-queue-resume]")!;
    expect(resume.textContent).toBe("继续队列");
    expect(resume.className).toContain("btn-primary");
    expect(resume.disabled).toBe(false);

    await clickEl(resume);
    expect(onResume).toHaveBeenCalledTimes(1);
    expect(onPause).not.toHaveBeenCalled();
  });

  it("请求进行中时切换键禁用并显示「暂停中…」，失败时行内呈现错误", async () => {
    await renderPopover({ paused: false, pausePending: true, error: "暂停失败：服务端 500" });
    await openPopover();

    const pause = container().querySelector<HTMLButtonElement>("[data-queue-pause]")!;
    expect(pause.disabled).toBe(true);
    expect(pause.textContent).toBe("暂停中…");
    const alert = container().querySelector('[role="alert"]')!;
    expect(alert.textContent).toContain("暂停失败：服务端 500");
  });
});

describe("队列按钮与弹出层（09c §6.3）", () => {
  it("按钮显示状态与并发；暂停时带 paused；弹出层里是并发面板", async () => {
    await renderPopover({ paused: true, concurrency: 3 });
    const chip = container().querySelector<HTMLButtonElement>(".queue-chip")!;
    expect(chip.textContent).toContain("队列已暂停");
    expect(chip.textContent).toContain("· 并发 3");
    expect(chip.className).toContain("paused");
    expect(chip.getAttribute("aria-expanded")).toBe("false");
    expect(container().querySelector("[data-queue-controls]")).toBeNull();

    await openPopover();
    expect(chip.getAttribute("aria-expanded")).toBe("true");
    const pop = container().querySelector('[role="dialog"]')!;
    expect(pop.getAttribute("aria-label")).toBe("识题队列");
    expect(chip.getAttribute("aria-controls")).toBe(pop.id);
    expect(pop.textContent).toContain("并发面板");
  });

  it("Esc 关闭并把焦点还给按钮；点外面也关闭", async () => {
    await renderPopover();
    await openPopover();
    await keyOn(document.body, "Escape");
    await flushMotion();
    expect(container().querySelector("[data-queue-controls]")).toBeNull();
    expect(document.activeElement).toBe(container().querySelector(".queue-chip"));

    await openPopover();
    // 弹出层里面点击不关。
    await mountedPointerDown(container().querySelector("[data-queue-controls]")!);
    expect(container().querySelector("[data-queue-controls]")).not.toBeNull();
    await mountedPointerDown(document.body);
    await flushMotion();
    expect(container().querySelector("[data-queue-controls]")).toBeNull();
  });
});

async function mountedPointerDown(target: Element): Promise<void> {
  await act(async () => {
    target.dispatchEvent(new Event("pointerdown", { bubbles: true }));
  });
}
