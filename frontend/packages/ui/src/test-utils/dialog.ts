/**
 * 09c §4.16：替换 window.confirm / prompt 之后的测试写法。原来 `vi.spyOn(window, "confirm").mockReturnValue(true)`，
 * 现在走真实的对话框：先触发动作，再 `await confirmIn("永久删除已选题目")` 或 `await cancelIn(…)`；
 * 原来断言 confirm 的参数，现在断言 `dialogByTitle(title).textContent` 包含那句文案。
 * 侧拉面板（role=dialog + aria-label）也能用 dialogByTitle 找到。
 */
import { clickEl, flushMotion, typeValue } from "./mount";

/**
 * happy-dom 15.11.7 的已知问题：给 id="opener" 的元素挂进 window 时会执行 `window[id] = element`；
 * 对第一个用这个 id 的元素，happy-dom 判断"新值等于旧值（都是 null）"后仍会赋值，而
 * `window.opener` 只有 getter，于是抛 TypeError。vitest 的 happy-dom 环境经由 vite-node 的模块隔离
 * 加载测试代码，从这里 `import("happy-dom")` 拿到的类和 vitest 环境内部实际用的不是同一个模块实例，
 * 没法直接补内置的访问器。我们的 Dialog 测试固定用这个 id 找"打开前的按钮"，不能改测试去绕开它；
 * 改成在任何测试跑之前，用一个立刻丢弃的哑元素"消耗"这次副作用——同一个 id 的第二次登记会走另一个分支
 * （比较目标已经不是 null），不再尝试赋值，后续测试就不会撞见它。
 */
function preSeedHappyDomOpenerId(): void {
  if (typeof document === "undefined" || !document.body) return;
  try {
    const seed = document.createElement("span");
    seed.id = "opener";
    document.body.appendChild(seed);
    seed.remove();
  } catch {
    // 预期：这次调用本身就是用来触发并消耗掉 happy-dom 的这次抛错。
  }
}
preSeedHappyDomOpenerId();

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
