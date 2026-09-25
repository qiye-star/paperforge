// @vitest-environment happy-dom
/**
 * `SectionHeader` 的交互契约（docs/plan/10 §3.6、docs/rebuild/10 §2.4c）。
 *
 * 两条规则钉死：
 *
 * 1. **非题目节开关在该节仍有题目时禁用**（`questionCount > 0`），空节时可用。
 * 2. **缺号 pill 是纯信息，绝不阻断入库**——它是非交互的 `<span role="status">`，渲染服务端
 *    给的 `missingNumbers` 原文，且不改变本节任何控件（包括右槽的入库入口）的 disabled 状态。
 *
 * 组件是 props-in/callbacks-out，不需要 QueryClient/DOM 之外的东西；回调用 `vi.fn()` 观测。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";

import { SectionHeader } from "./SectionHeader";
import type { ReviewSection } from "./reviewMachine";

function section(over: Partial<ReviewSection> = {}): ReviewSection {
  return {
    id: "s-1",
    label: "一、选择题",
    subject: "数学",
    ordinal: 0,
    isQuestionSection: true,
    pageFrom: 1,
    pageTo: 2,
    missingNumbers: [],
    ...over,
  };
}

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

function render(props: Parameters<typeof SectionHeader>[0]) {
  return act(async () => {
    root.render(createElement(SectionHeader, props));
  });
}

function noop() {
  return {
    onRename: vi.fn(),
    onChangeSubject: vi.fn(),
    onToggleQuestionSection: vi.fn(),
  };
}

describe("SectionHeader", () => {
  it("非题目节开关在该节有题时禁用，空节时可用", async () => {
    const handlers = noop();
    await render({ section: section(), questionCount: 2, ...handlers });

    const toggle = container.querySelector<HTMLInputElement>(".section-question-toggle input")!;
    expect(toggle.checked).toBe(true);
    expect(toggle.disabled).toBe(true);
    // 禁用时给出原因（title），不静默点不动。
    expect(container.querySelector(".section-question-toggle")!.getAttribute("title")).toBeTruthy();

    // 该节清空后，控件恢复可用。
    await render({ section: section(), questionCount: 0, ...handlers });
    const emptyToggle = container.querySelector<HTMLInputElement>(".section-question-toggle input")!;
    expect(emptyToggle.disabled).toBe(false);
  });

  it("空节的开关可点，dispatch 出『取消题目节』的回调", async () => {
    const handlers = noop();
    await render({ section: section(), questionCount: 0, ...handlers });

    const toggle = container.querySelector<HTMLInputElement>(".section-question-toggle input")!;
    await act(async () => {
      toggle.click();
    });
    expect(handlers.onToggleQuestionSection).toHaveBeenCalledWith(false);
  });

  it("缺号 pill 渲染服务端数字，且不阻断入库入口", async () => {
    const handlers = noop();
    const approve = createElement("button", { "data-testid": "approve" }, "入库");

    // 有缺号、但没有题目（因此也没有任何控件该被禁用）。
    await render({
      section: section({ missingNumbers: [19, 25] }),
      questionCount: 0,
      actionSlot: approve,
      ...handlers,
    });

    const pill = container.querySelector(".section-gap-pill")!;
    expect(pill.textContent).toContain("缺第 19、25 题");
    // 非交互：是 span，不是按钮，也没有 disabled/aria-disabled。
    expect(pill.tagName).toBe("SPAN");
    expect(pill.getAttribute("role")).toBe("status");
    expect(pill.hasAttribute("disabled")).toBe(false);
    expect(pill.getAttribute("aria-disabled")).toBeNull();

    // 入库入口仍然可点——缺号绝不 gate 它。
    const approveButton = container.querySelector<HTMLButtonElement>('[data-testid="approve"]')!;
    expect(approveButton.disabled).toBe(false);

    // 有缺号 vs 无缺号：整块 header 里 disabled 的控件集合完全一致（= 缺号不改变任何可用性）。
    const disabledWithGap = Array.from(container.querySelectorAll("[disabled]")).length;
    await render({
      section: section({ missingNumbers: [] }),
      questionCount: 0,
      actionSlot: approve,
      ...handlers,
    });
    const disabledWithoutGap = Array.from(container.querySelectorAll("[disabled]")).length;
    expect(disabledWithGap).toBe(disabledWithoutGap);
    expect(disabledWithGap).toBe(0);
  });

  it("有缺号但不给 actionSlot 也不影响开关：禁用只由题目数决定", async () => {
    const handlers = noop();
    await render({ section: section({ missingNumbers: [7] }), questionCount: 0, ...handlers });
    expect(container.querySelector<HTMLInputElement>(".section-question-toggle input")!.disabled).toBe(
      false,
    );
  });

  it("改名与改学科走回调（学科留空 = null）", async () => {
    const handlers = noop();
    await render({ section: section(), questionCount: 0, ...handlers });

    const name = container.querySelector<HTMLInputElement>(".section-name-input")!;
    const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
    await act(async () => {
      setValue.call(name, "二、解答题");
      name.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(handlers.onRename).toHaveBeenCalledWith("二、解答题");

    const subject = container.querySelector<HTMLSelectElement>(".section-subject-field select")!;
    const setSelectValue = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")!.set!;
    await act(async () => {
      setSelectValue.call(subject, "");
      subject.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(handlers.onChangeSubject).toHaveBeenCalledWith(null);
  });
});
