// @vitest-environment happy-dom
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { Dialog } from "./Dialog";
import { OneTimeSecretPanel, useOneTimeSecretGuard } from "./OneTimeSecretPanel";
import { $body, clickEl, flushMotion, keyOn, renderWithUi } from "./test-utils";

afterEach(() => {
  vi.restoreAllMocks();
});

describe("OneTimeSecretPanel", () => {
  it("显示密码、登录地址与「仅显示一次」提示；确认按钮回调", async () => {
    const ack = vi.fn();
    const view = await renderWithUi(<OneTimeSecretPanel label="初始密码" secret="Ab3-xyz" loginUrl="https://x.test/login" onAcknowledge={ack} />);
    expect(view.container.querySelector("[data-secret-value]")!.textContent).toBe("Ab3-xyz");
    expect(view.container.querySelector("[data-secret-note]")!.textContent).toContain("仅显示一次，关闭后无法再次查看");
    expect(view.container.querySelector("a")!.getAttribute("href")).toBe("https://x.test/login");
    await clickEl(view.container.querySelector("[data-secret-ack]"));
    expect(ack).toHaveBeenCalledOnce();
    await view.unmount();
  });

  it("复制成功走 clipboard；失败时选中文字并提示", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    const view = await renderWithUi(<OneTimeSecretPanel label="密码" secret="S3cret!" onAcknowledge={() => undefined} />);
    await clickEl(view.container.querySelector("[data-secret-copy]"));
    expect(writeText).toHaveBeenCalledWith("S3cret!");
    expect(view.container.querySelector("[data-secret-copy-state]")!.textContent).toBe("已复制");

    writeText.mockRejectedValue(new Error("denied"));
    await clickEl(view.container.querySelector("[data-secret-copy]"));
    expect(view.container.querySelector("[data-secret-copy-state]")!.textContent).toContain("Ctrl+C");
    expect(window.getSelection()?.toString()).toBe("S3cret!");
    await view.unmount();
  });

  it("不落盘：不写 localStorage / sessionStorage", async () => {
    const before = localStorage.length + sessionStorage.length;
    const view = await renderWithUi(<OneTimeSecretPanel label="密码" secret="zzz" onAcknowledge={() => undefined} />);
    expect(localStorage.length + sessionStorage.length).toBe(before);
    await view.unmount();
  });
});

function Host({ onClosed }: { onClosed: () => void }) {
  const [open, setOpen] = useState(true);
  const guard = useOneTimeSecretGuard(open, () => setOpen(false));
  return (
    <Dialog open={open} title="账号已创建" {...guard}>
      <OneTimeSecretPanel label="密码" secret="pw-1" onAcknowledge={() => { setOpen(false); onClosed(); }} />
    </Dialog>
  );
}

describe("useOneTimeSecretGuard", () => {
  it("显示期间 Esc / 遮罩 / 右上角关闭都无效；确认后才关闭", async () => {
    const closed = vi.fn();
    const view = await renderWithUi(<Host onClosed={closed} />);
    await flushMotion();
    await keyOn(document.body, "Escape");
    await clickEl($body(".ui-scrim"));
    await flushMotion();
    expect($body('[role="dialog"]')).not.toBeNull();
    expect($body('button[aria-label="关闭"]')).toBeNull();
    await clickEl($body("[data-secret-ack]"));
    await flushMotion();
    expect(closed).toHaveBeenCalledOnce();
    expect($body('[role="dialog"]')).toBeNull();
    await view.unmount();
  });
});
