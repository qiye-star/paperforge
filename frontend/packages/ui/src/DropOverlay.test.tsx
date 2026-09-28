// @vitest-environment happy-dom
import { act } from "react";
import { describe, expect, it, vi } from "vitest";

import { DropOverlay, matchesAccept } from "./DropOverlay";
import { flushMotion, keyOn, renderWithUi } from "./test-utils";

function drag(type: string, files: File[], types = ["Files"]) {
  const event = new Event(type, { bubbles: true, cancelable: true }) as DragEvent;
  Object.defineProperty(event, "dataTransfer", { value: { types, files, items: files.map(() => ({ kind: "file" })), dropEffect: "none" } });
  return event;
}

const pdf = new File(["%PDF"], "2021答案.pdf", { type: "application/pdf" });
const png = new File(["x"], "图.png", { type: "image/png" });

describe("matchesAccept", () => {
  it("按扩展名或 MIME（含 x/*）", () => {
    expect(matchesAccept(pdf, ".pdf")).toBe(true);
    expect(matchesAccept(new File([""], "A.PDF"), ".pdf")).toBe(true);
    expect(matchesAccept(png, "application/pdf,.pdf")).toBe(false);
    expect(matchesAccept(png, "image/*")).toBe(true);
  });
});

describe("DropOverlay", () => {
  it("只在拖的是文件时出现；标题带数量；松手回调并报告滤掉几个", async () => {
    const onFiles = vi.fn();
    const view = await renderWithUi(<DropOverlay onFiles={onFiles} accept="application/pdf,.pdf" title={(n) => `松手即可导入 ${n} 份 PDF`} hint="拖到这里的文件会并入选中清单" />);
    await act(async () => { window.dispatchEvent(drag("dragenter", [], ["text/plain"])); });
    expect(view.container.querySelector(".ui-drop")).toBeNull();
    await act(async () => { window.dispatchEvent(drag("dragenter", [pdf, png])); });
    expect(view.container.querySelector(".ui-drop b")?.textContent).toBe("松手即可导入 2 份 PDF");
    await act(async () => { window.dispatchEvent(drag("drop", [pdf, png])); });
    await flushMotion();
    expect(onFiles).toHaveBeenCalledWith([pdf], 1);
    expect(view.container.querySelector(".ui-drop")).toBeNull();
    await view.unmount();
  });

  it("拖出窗口（dragleave 计数归零）或 Esc 消失；disabled 时不出现", async () => {
    const view = await renderWithUi(<DropOverlay onFiles={vi.fn()} title={() => "x"} />);
    await act(async () => { window.dispatchEvent(drag("dragenter", [pdf])); });
    await act(async () => { window.dispatchEvent(drag("dragleave", [pdf])); });
    await flushMotion();
    expect(view.container.querySelector(".ui-drop")).toBeNull();
    await act(async () => { window.dispatchEvent(drag("dragenter", [pdf])); });
    await keyOn(window.document.body, "Escape");
    await flushMotion();
    expect(view.container.querySelector(".ui-drop")).toBeNull();
    await view.render(<DropOverlay disabled onFiles={vi.fn()} title={() => "x"} />);
    await act(async () => { window.dispatchEvent(drag("dragenter", [pdf])); });
    expect(view.container.querySelector(".ui-drop")).toBeNull();
    await view.unmount();
  });
});
