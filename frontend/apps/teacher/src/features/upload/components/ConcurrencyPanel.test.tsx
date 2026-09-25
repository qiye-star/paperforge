// @vitest-environment happy-dom
/**
 * `ConcurrencyPanel` 的两条界面契约（findings fix round 1，对应 T13 报告 Concern 4）。
 *
 * 「应用」把值交给页面（`orchestration.setConcurrency` + `PUT /queue/concurrency` 持久化）。
 * 持久化**可能失败**——页面乐观地把面板值推到新值，失败后回滚。面板必须：
 *
 * 1. 把失败**显示出来**（house pattern：面板内一行 `.error`，不是 toast）。
 * 2. 输入框与「当前并发 N 份」**退回上一个已生效的值**——不假装新值生效了。
 *
 * 面板是纯展示（错误以 prop 注入，状态在 `UploadPage`），所以这里不需要 Query/Router；
 * 失败回滚用「props 改变后重新渲染」模拟页面那两次状态更新（乐观推进 → 失败回滚）。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";

import { ConcurrencyPanel } from "./ConcurrencyPanel";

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
  vi.clearAllMocks();
});

async function renderPanel(props: {
  value: number;
  error?: string | null;
  saving?: boolean;
}): Promise<{ onApply: ReturnType<typeof vi.fn> }> {
  const onApply = vi.fn();
  await act(async () => {
    root.render(
      createElement(ConcurrencyPanel, {
        value: props.value,
        error: props.error ?? null,
        saving: props.saving ?? false,
        isRunning: false,
        onApply,
      }),
    );
  });
  return { onApply };
}

function input(): HTMLInputElement {
  const element = container.querySelector<HTMLInputElement>(".upload-concurrency-inputs input");
  if (!element) throw new Error("找不到并发数输入框");
  return element;
}

function applyButton(): HTMLButtonElement {
  const button = container.querySelector<HTMLButtonElement>(".upload-concurrency-inputs button");
  if (!button) throw new Error("找不到「应用」按钮");
  return button;
}

describe("应用按钮", () => {
  it("把当前值交给页面（onApply）", async () => {
    const { onApply } = await renderPanel({ value: 3 });

    await act(async () => {
      applyButton().click();
    });

    expect(onApply).toHaveBeenCalledWith(3);
  });
});

describe("持久化失败（PUT /queue/concurrency 被拒）", () => {
  it("面板内呈现错误，且输入框退回上一个已生效的值——不假装新值生效", async () => {
    // 页面初始态：权威值 2。
    await renderPanel({ value: 2 });
    expect(input().value).toBe("2");

    // 乐观推进：页面先把值改成 4（`setConcurrencyValue(4)`）并转发给正在跑的 controller。
    await renderPanel({ value: 4 });
    expect(input().value).toBe("4");

    // 请求被拒：页面回滚到 2 并把错误交给面板。
    await renderPanel({ value: 2, error: "服务暂时不可用" });

    const error = container.querySelector(".upload-concurrency p.error");
    expect(error).not.toBeNull();
    expect(error?.textContent).toContain("服务暂时不可用");

    // 输入框与现值都退回旧值——新值没有生效。
    expect(input().value).toBe("2");
    expect(container.textContent).toContain("当前并发 2 份");
  });

  it("没有错误时不渲染错误行", async () => {
    await renderPanel({ value: 2 });
    expect(container.querySelector(".upload-concurrency p.error")).toBeNull();
  });
});
