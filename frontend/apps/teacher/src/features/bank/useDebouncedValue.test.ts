// @vitest-environment happy-dom
/**
 * `useDebouncedValue`——题库检索防抖（Task F0 brief §四，220ms 默认，规格 §1.3）。
 * 普通 `useEffect + setTimeout`：值变化重新起一个定时器（旧定时器被 cleanup 清掉），
 * 卸载时同样靠 cleanup 清掉，不残留悬空的 `setState`。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";

import { useDebouncedValue } from "./useDebouncedValue";

let container: HTMLDivElement;
let root: Root;
let latest: string;

function Probe({ value, delayMs }: { value: string; delayMs?: number }) {
  latest = useDebouncedValue(value, delayMs);
  return null;
}

async function render(value: string, delayMs?: number): Promise<void> {
  await act(async () => {
    root.render(createElement(Probe, { value, delayMs }));
  });
}

async function advance(ms: number): Promise<void> {
  await act(async () => {
    vi.advanceTimersByTime(ms);
  });
}

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.useFakeTimers();
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => {
    root.unmount();
  });
  container.remove();
  vi.useRealTimers();
  vi.clearAllMocks();
});

describe("useDebouncedValue", () => {
  it("挂载时立即返回当前值", async () => {
    await render("三角函数");
    expect(latest).toBe("三角函数");
  });

  it("默认 220ms：变化后在延迟内保持旧值，延迟到点才切换", async () => {
    await render("a");
    await render("ab");
    await advance(219);
    expect(latest).toBe("a");
    await advance(1);
    expect(latest).toBe("ab");
  });

  it("延迟内的多次变化被合并：只在最后一次变化后的延迟落定", async () => {
    await render("a");
    await render("ab");
    await advance(100);
    await render("abc"); // 在旧定时器触发前又变了一次——旧定时器应被 cleanup 清掉
    await advance(199); // 219 - 100 + ... 从第二次变化起重新计时，199ms 还不够
    expect(latest).toBe("a");
    await advance(21);
    expect(latest).toBe("abc");
  });

  it("自定义 delayMs", async () => {
    await render("a", 50);
    await render("ab", 50);
    await advance(49);
    expect(latest).toBe("a");
    await advance(1);
    expect(latest).toBe("ab");
  });

  it("卸载后不再触发挂起的更新（cleanup 清掉了定时器，不会报 setState-on-unmounted 警告）", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    await render("a");
    await render("ab");
    await act(async () => {
      root.unmount();
    });
    await advance(500);
    expect(errorSpy).not.toHaveBeenCalled();
    errorSpy.mockRestore();
  });
});
