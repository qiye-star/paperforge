/**
 * 09c §4.16：替换 window.confirm / prompt 之后的测试写法。原来 `vi.spyOn(window, "confirm").mockReturnValue(true)`，
 * 现在走真实的对话框：先触发动作，再 `await confirmIn("永久删除已选题目")` 或 `await cancelIn(…)`；
 * 原来断言 confirm 的参数，现在断言 `dialogByTitle(title).textContent` 包含那句文案。
 * 侧拉面板（role=dialog + aria-label）也能用 dialogByTitle 找到。
 */
import { clickEl, flushMotion, typeValue } from "./mount";

function titleOf(dialog: Element): string {
  const id = dialog.getAttribute("aria-labelledby");
  if (id) return document.getElementById(id)?.textContent ?? "";
  return dialog.getAttribute("aria-label") ?? "";
}

export function queryDialog(title: string): HTMLElement | null {
  const dialogs = [...document.querySelectorAll<HTMLElement>('[role="dialog"],[role="alertdialog"]')];
  return dialogs.find((dialog) => titleOf(dialog).includes(title)) ?? null;
}

export function dialogByTitle(title: string): HTMLElement {
  const hit = queryDialog(title);
  if (!hit) {
    const all = [...document.querySelectorAll('[role="dialog"],[role="alertdialog"]')].map(titleOf);
    throw new Error(`dialogByTitle：找不到「${title}」；现有：${all.join(" | ") || "（无）"}`);
  }
  return hit;
}

export async function confirmIn(title: string): Promise<void> {
  await clickEl(dialogByTitle(title).querySelector("[data-dialog-confirm]"));
  await flushMotion();
}

export async function cancelIn(title: string): Promise<void> {
  await clickEl(dialogByTitle(title).querySelector("[data-dialog-cancel]"));
  await flushMotion();
}

export async function submitPrompt(title: string, value: string): Promise<void> {
  const dialog = dialogByTitle(title);
  await typeValue(dialog.querySelector("[data-dialog-input]"), value);
  await clickEl(dialog.querySelector("[data-dialog-confirm]"));
  await flushMotion();
}
