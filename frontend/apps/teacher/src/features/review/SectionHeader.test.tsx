// @vitest-environment happy-dom
/**
 * `SectionHeader` 的交互契约（docs/plan/10 §3.6、docs/rebuild/10 §2.4c）。
 *
 * 两条规则钉死：
 *
 * 1. **非题目节开关在该节仍有题目时禁用**（`questionCount > 0`），空节时可用。
 * 2. **缺号 pill 是纯信息，绝不阻断入库**——它是非交互的 `<span role="status">`，渲染服务端
 *    给的 `missingNumbers` 原文，且不改变 header 里任何控件的 disabled 状态（有缺号 / 无缺号
 *    时 disabled 集合完全一致，= 缺号不改变任何可用性）。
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
    subjectNeedsReview: false,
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

  it("缺号 pill 渲染服务端数字，且不改变节内任何控件的可用性", async () => {
    const handlers = noop();

    // questionCount > 0 → 开关本就禁用，这是 header 里唯一的 disabled 控件。
    await render({
      section: section({ missingNumbers: [19, 25] }),
      questionCount: 2,
      ...handlers,
    });

    const pill = container.querySelector(".section-gap-pill")!;
    expect(pill.textContent).toContain("缺第 19、25 题");
    // 非交互：是 span，不是按钮，也没有 disabled/aria-disabled——教师可以忽略它直接入库。
    expect(pill.tagName).toBe("SPAN");
    expect(pill.getAttribute("role")).toBe("status");
    expect(pill.hasAttribute("disabled")).toBe(false);
    expect(pill.getAttribute("aria-disabled")).toBeNull();

    // 缺号 pill 绝不新增/移除任何 disabled 控件：整块 header 的 disabled 集合
    // 就是「questionCount 决定的那个开关」，与有无缺号完全无关。
    const withGap = Array.from(container.querySelectorAll("[disabled]"));
    expect(withGap).toEqual([container.querySelector(".section-question-toggle input")]);

    await render({
      section: section({ missingNumbers: [] }),
      questionCount: 2,
      ...handlers,
    });
    const withoutGap = Array.from(container.querySelectorAll("[disabled]"));
    expect(withoutGap).toEqual([container.querySelector(".section-question-toggle input")]);
    expect(withoutGap.length).toBe(withGap.length);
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

describe("SectionHeader · 10d §四 学科待确认", () => {
  it("subjectNeedsReview 时在学科下拉旁挂徽标，点它回调 onConfirmSubject；改下拉照旧走 onChangeSubject", async () => {
    const handlers = noop();
    const onConfirmSubject = vi.fn();
    await render({
      section: section({ subjectNeedsReview: true }),
      questionCount: 3,
      ...handlers,
      onConfirmSubject,
    });
    const badge = container.querySelector<HTMLButtonElement>("button[data-subject-review]")!;
    expect(badge.textContent).toContain("学科待确认");
    expect(badge.title).toContain("认可当前学科");
    await act(async () => {
      badge.click();
    });
    expect(onConfirmSubject).toHaveBeenCalledTimes(1);

    const select = container.querySelector<HTMLSelectElement>('select[aria-label="分节学科"]')!;
    const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")!.set!;
    await act(async () => {
      setter.call(select, "物理");
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(handlers.onChangeSubject).toHaveBeenCalledWith("物理");
  });

  it("没有待确认标记时不渲染徽标", async () => {
    await render({ section: section(), questionCount: 3, ...noop(), onConfirmSubject: vi.fn() });
    expect(container.querySelector("[data-subject-review]")).toBeNull();
  });
});
