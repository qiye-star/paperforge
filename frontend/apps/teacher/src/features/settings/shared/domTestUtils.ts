/**
 * 设置页组件测试的最小 DOM 工具（项目不用 @testing-library，照 upload/review 测试的手法：
 * `createRoot` + `act` + 原生事件）。只给 `*.test.tsx` 用。
 */
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";

export interface Mounted {
  container: HTMLDivElement;
  render: (node: ReactNode) => Promise<void>;
  unmount: () => Promise<void>;
}

export function createMount(): Mounted {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root: Root = createRoot(container);
  return {
    container,
    render: async (node) => {
      await act(async () => {
        root.render(node);
      });
    },
    unmount: async () => {
      await act(async () => {
        root.unmount();
      });
      container.remove();
    },
  };
}

/** 让 mutation 回调链（几层 `.then`）跑完。 */
export async function flush(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

export async function click(element: Element | null | undefined): Promise<void> {
  if (!element) throw new Error("click: 元素不存在");
  await act(async () => {
    (element as HTMLElement).click();
  });
}

const inputValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
const selectValue = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")!.set!;

/** 给受控 `<input>` 赋值：必须走原生 setter，否则 React 的值追踪会吞掉这次变化。 */
export async function typeInto(element: Element | null | undefined, value: string): Promise<void> {
  if (!(element instanceof HTMLInputElement)) throw new Error("typeInto: 不是 input");
  await act(async () => {
    inputValue.call(element, value);
    element.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

export async function chooseOption(element: Element | null | undefined, value: string): Promise<void> {
  if (!(element instanceof HTMLSelectElement)) throw new Error("chooseOption: 不是 select");
  await act(async () => {
    selectValue.call(element, value);
    element.dispatchEvent(new Event("change", { bubbles: true }));
  });
}

export function buttonByText(root: ParentNode, text: string): HTMLButtonElement | undefined {
  return [...root.querySelectorAll("button")].find((button) => button.textContent?.includes(text));
}
