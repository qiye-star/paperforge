// @vitest-environment happy-dom
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { ConfirmDialog, Dialog, PromptDialog } from "./Dialog";
import { $body, cancelIn, clickEl, confirmIn, createUiMount, dialogByTitle, flushMotion, keyOn, queryDialog, submitPrompt, typeValue, type UiMounted } from "./test-utils";

let view: UiMounted | null = null;
afterEach(async () => {
  await view?.unmount();
  view = null;
});

function Harness({ dismissible = true }: { dismissible?: boolean }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      {/* 不用 id="opener"：happy-dom 会把这个 id 特殊处理成 window.opener（只有 getter），赋值时抛错。 */}
      <button id="open-dialog" onClick={() => setOpen(true)}>打开</button>
      <Dialog open={open} onClose={() => setOpen(false)} title="试卷详情" description="说明文字" dismissible={dismissible} className="doc-details">
        <input id="inside" />
      </Dialog>
    </>
  );
}

describe("Dialog", () => {
  it("挂在 body；modal 语义；标题与说明关联；锁住背后滚动", async () => {
    view = createUiMount();
    await view.render(<Harness />);
    await clickEl(view.container.querySelector("#open-dialog"));
    const dialog = dialogByTitle("试卷详情");
    expect(view.container.contains(dialog)).toBe(false);
    expect(dialog.getAttribute("aria-modal")).toBe("true");
    expect(dialog.classList.contains("doc-details")).toBe(true);
    expect(document.getElementById(dialog.getAttribute("aria-describedby")!)?.textContent).toBe("说明文字");
    expect(document.documentElement.hasAttribute("data-scroll-lock")).toBe(true);
  });

  it("Esc 与点遮罩关闭，焦点回到打开前的按钮", async () => {
    view = createUiMount();
    await view.render(<Harness />);
    const opener = view.container.querySelector<HTMLButtonElement>("#open-dialog")!;
    opener.focus();
    await clickEl(opener);
    expect(document.activeElement?.id).toBe("inside");
    await keyOn(document.activeElement, "Escape");
    await flushMotion();
    expect(queryDialog("试卷详情")).toBeNull();
    expect(document.activeElement).toBe(opener);
    expect(document.documentElement.hasAttribute("data-scroll-lock")).toBe(false);
    await clickEl(opener);
    await clickEl($body(".ui-scrim"));
    await flushMotion();
    expect(queryDialog("试卷详情")).toBeNull();
  });

  it("dismissible=false 时 Esc 与遮罩都不关", async () => {
    view = createUiMount();
    await view.render(<Harness dismissible={false} />);
    await clickEl(view.container.querySelector("#open-dialog"));
    await keyOn(document.activeElement, "Escape");
    await clickEl($body(".ui-scrim"));
    await flushMotion();
    expect(queryDialog("试卷详情")).not.toBeNull();
  });
});

describe("ConfirmDialog", () => {
  it("danger：朱红实底确认键、默认聚焦取消；message 保留换行；确认 / 取消各自回调", async () => {
    const onConfirm = vi.fn();
    const onCancel = vi.fn();
    view = createUiMount();
    await view.render(
      <ConfirmDialog open title="永久删除已选题目" message={"确定永久删除已选的 2 道题吗？\n\n此操作无法撤销；原试卷仍会保留。"} confirmLabel="永久删除" tone="danger" onConfirm={onConfirm} onCancel={onCancel} />,
    );
    const dialog = dialogByTitle("永久删除已选题目");
    expect(dialog.getAttribute("role")).toBe("alertdialog");
    expect(dialog.querySelector("[data-dialog-confirm]")!.classList.contains("btn-danger-solid")).toBe(true);
    expect(document.activeElement).toBe(dialog.querySelector("[data-dialog-cancel]"));
    expect(dialog.querySelector(".ui-confirm-message")?.textContent).toContain("此操作无法撤销");
    await confirmIn("永久删除已选题目");
    expect(onConfirm).toHaveBeenCalledOnce();
    await cancelIn("永久删除已选题目");
    expect(onCancel).toHaveBeenCalledOnce();
  });

  it("pending 时按钮禁用、Esc 不关；error 行内显示", async () => {
    const onCancel = vi.fn();
    view = createUiMount();
    await view.render(<ConfirmDialog open title="删除模型" confirmLabel="删除" pending error="删除失败" onConfirm={vi.fn()} onCancel={onCancel} />);
    const dialog = dialogByTitle("删除模型");
    expect(dialog.querySelector<HTMLButtonElement>("[data-dialog-confirm]")!.disabled).toBe(true);
    await keyOn(document.activeElement ?? dialog, "Escape");
    expect(onCancel).not.toHaveBeenCalled();
    expect(dialog.querySelector('[role="alert"]')?.textContent).toBe("删除失败");
  });
});

describe("PromptDialog", () => {
  it("默认值预填；空白时确认键禁用；回车提交；校验失败在输入框下方给错误", async () => {
    const onSubmit = vi.fn();
    view = createUiMount();
    await view.render(
      <PromptDialog open title="重命名文件夹" label="名称" defaultValue="七年级" confirmLabel="保存" validate={(v) => (v === "坏名字" ? "名称不可用" : null)} onSubmit={onSubmit} onCancel={vi.fn()} />,
    );
    const dialog = dialogByTitle("重命名文件夹");
    const input = dialog.querySelector<HTMLInputElement>("[data-dialog-input]")!;
    expect(input.value).toBe("七年级");
    await typeValue(input, "   ");
    expect(dialog.querySelector<HTMLButtonElement>("[data-dialog-confirm]")!.disabled).toBe(true);
    await typeValue(input, "坏名字");
    await clickEl(dialog.querySelector("[data-dialog-confirm]"));
    expect(dialog.querySelector('[role="alert"]')?.textContent).toBe("名称不可用");
    expect(onSubmit).not.toHaveBeenCalled();
    await submitPrompt("重命名文件夹", "八年级");
    expect(onSubmit).toHaveBeenCalledWith("八年级");
  });
});
