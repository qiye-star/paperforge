/**
 * 09c §4.16：组件测试的挂载工具（项目不用 @testing-library：createRoot + act + 原生事件）。
 * createUiMount 默认包 <UiProviders motionFeatures={domMax}>——同步装入动画特性，AnimatePresence 的退场
 * 才能在 flushMotion 之后结束。只给测试用，不进生产包（package.json 单独的 "./test-utils" 入口）。
 */
import { domMax } from "motion/react";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";

import { UiProviders } from "../UiProviders";

export interface UiMounted {
  container: HTMLDivElement;
  render: (node: ReactNode) => Promise<void>;
  unmount: () => Promise<void>;
}

export function createUiMount(options: { providers?: boolean } = {}): UiMounted {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root: Root = createRoot(container);
  const wrap = (node: ReactNode) =>
    options.providers === false ? node : <UiProviders motionFeatures={domMax}>{node}</UiProviders>;
  return {
    container,
    render: async (node) => {
      await act(async () => {
        root.render(wrap(node));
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

export async function renderWithUi(node: ReactNode): Promise<UiMounted> {
  const mounted = createUiMount();
  await mounted.render(node);
  return mounted;
}

/** skipAnimations 下动画当帧结束，AnimatePresence 的卸载在之后一两帧。等待时长取 T0 Step 6 实测可用的值。 */
export async function flushMotion(frames = 2): Promise<void> {
  await act(async () => {
    for (let index = 0; index < frames; index += 1) await new Promise((resolve) => setTimeout(resolve, 20));
  });
}

export function $body<E extends Element = HTMLElement>(selector: string): E | null {
  return document.body.querySelector<E>(selector);
}

export async function clickEl(element: Element | null | undefined): Promise<void> {
  if (!element) throw new Error("clickEl: 元素不存在");
  await act(async () => {
    (element as HTMLElement).click();
  });
}

export async function keyOn(element: Element | null | undefined, key: string, init: KeyboardEventInit = {}): Promise<void> {
  if (!element) throw new Error("keyOn: 元素不存在");
  await act(async () => {
    element.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...init }));
  });
}

const inputValueSetter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
const textareaValueSetter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!;

/** 给受控输入框赋值：走原生 setter，否则 React 的值追踪会吞掉这次变化。 */
export async function typeValue(element: Element | null | undefined, value: string): Promise<void> {
  if (element instanceof HTMLInputElement) {
    await act(async () => {
      inputValueSetter.call(element, value);
      element.dispatchEvent(new Event("input", { bubbles: true }));
    });
    return;
  }
  if (element instanceof HTMLTextAreaElement) {
    await act(async () => {
      textareaValueSetter.call(element, value);
      element.dispatchEvent(new Event("input", { bubbles: true }));
    });
    return;
  }
  throw new Error("typeValue: 不是 input / textarea");
}
