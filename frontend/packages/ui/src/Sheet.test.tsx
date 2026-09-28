// @vitest-environment happy-dom
import { useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { clampSheetWidth, Sheet } from "./Sheet";
import { $body, clickEl, createUiMount, flushMotion, keyOn, type UiMounted } from "./test-utils";

// dialogByTitle / queryDialog 镜像 test-utils/dialog.ts（T4 实现）：查找 [role=dialog]，
// 其 aria-label 或 aria-labelledby 指向的文本包含给定标题。
function dialogByTitle(title: string): HTMLElement {
  const found = queryDialog(title);
  if (!found) throw new Error(`dialogByTitle: 找不到标题为「${title}」的对话框`);
  return found;
}

function queryDialog(title: string): HTMLElement | null {
  const dialogs = [...document.querySelectorAll<HTMLElement>('[role="dialog"]')];
  return (
    dialogs.find((dialog) => {
      const label = dialog.getAttribute("aria-label");
      if (label?.includes(title)) return true;
      const labelledBy = dialog.getAttribute("aria-labelledby");
      if (labelledBy) {
        const labelEl = document.getElementById(labelledBy);
        if (labelEl?.textContent?.includes(title)) return true;
      }
      return false;
    }) ?? null
  );
}

let view: UiMounted | null = null;
beforeEach(() => {
  localStorage.clear();
  Object.defineProperty(window, "innerWidth", { configurable: true, value: 1440 });
});
afterEach(async () => {
  await view?.unmount();
  view = null;
});

function Harness({ onClose }: { onClose?: () => void }) {
  const [open, setOpen] = useState(true);
  return (
    <Sheet open={open} onClose={() => { onClose?.(); setOpen(false); }} title="选题篮" width={420} minWidth={360} maxWidth={760} storageKey="test.sheetW" className="question-basket" footer={<button id="foot">去组卷</button>}>
      <p id="body">内容</p>
    </Sheet>
  );
}

describe("clampSheetWidth", () => {
  it("夹在 [minWidth, min(maxWidth, 视口 − 200 − offsetRight)]", () => {
    expect(clampSheetWidth(300, { minWidth: 360, maxWidth: 760, viewport: 1440, offsetRight: 0 })).toBe(360);
    expect(clampSheetWidth(900, { minWidth: 360, maxWidth: 760, viewport: 1440, offsetRight: 0 })).toBe(760);
    expect(clampSheetWidth(900, { minWidth: 420, maxWidth: 2000, viewport: 1440, offsetRight: 600 })).toBe(640);
    expect(clampSheetWidth(500, { minWidth: 420, maxWidth: 2000, viewport: 900, offsetRight: 600 })).toBe(420);
  });
});

describe("Sheet", () => {
  it("挂在 body；role=dialog + aria-label；类名挂在面板上；有遮罩", async () => {
    view = createUiMount();
    await view.render(<Harness />);
    const sheet = dialogByTitle("选题篮");
    expect(sheet.classList.contains("question-basket")).toBe(true);
    expect(sheet.style.width).toBe("420px");
    expect($body(".ui-sheet-scrim")).not.toBeNull();
    expect(sheet.querySelector("#foot")).not.toBeNull();
  });

  it("Esc 与遮罩交给 onClose（由调用方决定要不要先问）", async () => {
    const onClose = vi.fn();
    view = createUiMount();
    await view.render(<Harness onClose={onClose} />);
    await keyOn(document.activeElement, "Escape");
    await flushMotion();
    expect(onClose).toHaveBeenCalledOnce();
    expect(queryDialog("选题篮")).toBeNull();
  });

  it("拖动把手：键盘 ← 加宽 40、→ 变窄 40，写进本机；再打开时读回（并夹取）", async () => {
    view = createUiMount();
    await view.render(<Harness />);
    const handle = $body('[role="separator"]')!;
    expect(handle.getAttribute("aria-orientation")).toBe("vertical");
    await keyOn(handle, "ArrowLeft");
    expect(dialogByTitle("选题篮").style.width).toBe("460px");
    await keyOn(handle, "ArrowRight");
    await keyOn(handle, "ArrowRight");
    expect(dialogByTitle("选题篮").style.width).toBe("380px");
    expect(localStorage.getItem("test.sheetW")).toBe("380");
    await view.unmount();
    localStorage.setItem("test.sheetW", "5000");
    view = createUiMount();
    await view.render(<Harness />);
    expect(dialogByTitle("选题篮").style.width).toBe("760px");
  });

  it("本机存储读写失败时照样能用", async () => {
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => { throw new Error("blocked"); });
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => { throw new Error("blocked"); });
    view = createUiMount();
    await view.render(<Harness />);
    await keyOn($body('[role="separator"]'), "ArrowLeft");
    expect(dialogByTitle("选题篮").style.width).toBe("460px");
    vi.restoreAllMocks();
  });

  it("modal=false：没有遮罩；offsetRight 让它贴在另一个面板左边", async () => {
    view = createUiMount();
    await view.render(<Sheet open modal={false} onClose={vi.fn()} ariaLabel="原卷对照" width={560} offsetRight={600}><p>原卷</p></Sheet>);
    expect($body(".ui-sheet-scrim")).toBeNull();
    expect(dialogByTitle("原卷对照").style.right).toBe("600px");
  });

  it("模态面板 + 非模态伙伴：Tab 从模态面板最后一个可聚焦元素进到伙伴里、再绕回；伙伴里按 Esc 只关伙伴", async () => {
    const closeMain = vi.fn();
    const closeSide = vi.fn();
    view = createUiMount();
    await view.render(
      <>
        <Sheet open onClose={closeMain} ariaLabel="编辑" width={600} zIndex={51} hasCompanion footer={<button id="main-last">保存</button>}>
          <button id="main-first">原卷对照</button>
        </Sheet>
        <Sheet open modal={false} onClose={closeSide} ariaLabel="原卷对照" width={560} offsetRight={600} zIndex={50} resizable={false}>
          <button id="side-btn">下一页</button>
        </Sheet>
      </>,
    );
    const main = dialogByTitle("编辑");
    const side = dialogByTitle("原卷对照");
    expect(main.hasAttribute("aria-modal")).toBe(false); // 有伙伴时不标 aria-modal
    expect(side.hasAttribute("data-ui-sheet-companion")).toBe(true);
    expect($body<HTMLElement>(".ui-sheet-scrim")!.style.zIndex).toBe("49"); // 遮罩 < 伙伴 50 < 模态 51

    $body<HTMLButtonElement>("#main-last")!.focus();
    await keyOn(document.activeElement, "Tab");
    expect(document.activeElement?.id).toBe("side-btn");
    await keyOn(document.activeElement, "Tab");
    expect(main.contains(document.activeElement)).toBe(true);
    $body<HTMLButtonElement>("#side-btn")!.focus();
    await keyOn(document.activeElement, "Tab", { shiftKey: true });
    expect(document.activeElement?.id).toBe("main-last");

    $body<HTMLButtonElement>("#side-btn")!.focus();
    await keyOn(document.activeElement, "Escape");
    expect(closeSide).toHaveBeenCalledTimes(1);
    expect(closeMain).not.toHaveBeenCalled();
    $body<HTMLButtonElement>("#main-first")!.focus();
    await keyOn(document.activeElement, "Escape");
    expect(closeMain).toHaveBeenCalledTimes(1);
    expect(closeSide).toHaveBeenCalledTimes(1);
  });

  it("关闭按钮", async () => {
    view = createUiMount();
    await view.render(<Harness />);
    await clickEl(dialogByTitle("选题篮").querySelector('button[aria-label="关闭"]'));
    await flushMotion();
    expect(queryDialog("选题篮")).toBeNull();
  });
});
