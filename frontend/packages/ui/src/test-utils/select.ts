/**
 * 09c §4.16：替换原生 <select> 之后的测试写法。原来 `chooseOption(selectEl, value)` 按值选，现在按选项文字选：
 *   await pickOption("题型", "多选题");
 *   expectSelectValue("题型", "多选题");
 * 名字按按钮的 aria-label → aria-labelledby → 外层 <label> 文字 → 按钮文字 依次取，含子串即命中。
 */
import { expect } from "vitest";

import { clickEl, flushMotion, keyOn } from "./mount";

function accessibleName(button: HTMLButtonElement): string {
  const label = button.getAttribute("aria-label");
  if (label) return label;
  const ids = button.getAttribute("aria-labelledby");
  if (ids) return ids.split(" ").map((id) => document.getElementById(id)?.textContent ?? "").join(" ");
  return button.closest("label")?.textContent ?? button.textContent ?? "";
}

export function findSelect(name: string, root: ParentNode = document): HTMLButtonElement {
  const triggers = [...root.querySelectorAll<HTMLButtonElement>('button[aria-haspopup="listbox"]')];
  const hit = triggers.find((button) => accessibleName(button).includes(name));
  if (!hit) throw new Error(`findSelect：找不到「${name}」；现有：${triggers.map(accessibleName).join(" | ") || "（无）"}`);
  return hit;
}

function resolve(trigger: HTMLButtonElement | string, root?: ParentNode): HTMLButtonElement {
  return typeof trigger === "string" ? findSelect(trigger, root) : trigger;
}

function listboxOf(trigger: HTMLButtonElement): HTMLElement {
  const id = trigger.getAttribute("aria-controls");
  const list = id ? document.getElementById(id) : null;
  if (!list) throw new Error("listboxOf：列表没有打开");
  return list;
}

export async function openSelect(trigger: HTMLButtonElement | string, root?: ParentNode): Promise<HTMLElement> {
  const button = resolve(trigger, root);
  if (button.getAttribute("aria-expanded") !== "true") await clickEl(button);
  return listboxOf(button);
}

/** 读出全部选项文字（打开 → 读 → Esc 关上）。 */
export async function readOptions(trigger: HTMLButtonElement | string, root?: ParentNode): Promise<string[]> {
  const button = resolve(trigger, root);
  const list = await openSelect(button);
  const labels = [...list.querySelectorAll('[role="option"] .ui-select-label')].map((element) => element.textContent ?? "");
  await keyOn(document.activeElement ?? list, "Escape");
  await flushMotion();
  return labels;
}

export async function pickOption(trigger: HTMLButtonElement | string, optionLabel: string, root?: ParentNode): Promise<void> {
  const button = resolve(trigger, root);
  const list = await openSelect(button);
  const options = [...list.querySelectorAll<HTMLElement>('[role="option"]')];
  const hit = options.find((option) => option.querySelector(".ui-select-label")?.textContent === optionLabel);
  if (!hit) throw new Error(`pickOption：没有「${optionLabel}」；现有：${options.map((o) => o.querySelector(".ui-select-label")?.textContent).join(" | ")}`);
  await clickEl(hit);
  await flushMotion();
}

export function expectSelectValue(trigger: HTMLButtonElement | string, label: string, root?: ParentNode): void {
  expect(resolve(trigger, root).querySelector(".ui-select-value")?.textContent).toBe(label);
}
