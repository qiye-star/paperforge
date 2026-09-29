// @vitest-environment happy-dom
import { act } from "react";
import { afterEach, describe, expect, it } from "vitest";

import { useConfirm, usePrompt } from "./DialogProvider";
import { cancelIn, clickEl, confirmIn, createUiMount, dialogByTitle, flushMotion, queryDialog, submitPrompt, type UiMounted } from "./test-utils";

let view: UiMounted | null = null;
afterEach(async () => {
  await view?.unmount();
  view = null;
});

const results: unknown[] = [];

function Buttons() {
  const confirm = useConfirm();
  const prompt = usePrompt();
  return (
    <>
      <button id="c" onClick={async () => results.push(await confirm({ title: "拆开合并卡片", message: "把这道题从题库的合并卡片里拆出来？", confirmLabel: "拆开" }))} />
      <button id="p" onClick={async () => results.push(await prompt({ title: "新建文件夹名称", label: "名称", confirmLabel: "创建" }))} />
    </>
  );
}

function TwoPrompts() {
  const prompt = usePrompt();
  return (
    <>
      <button id="p1" onClick={async () => results.push(await prompt({ title: "重命名文件夹", label: "名称", defaultValue: "七年级", confirmLabel: "保存" }))} />
      <button id="p2" onClick={async () => results.push(await prompt({ title: "重命名文件夹", label: "名称", defaultValue: "八年级", confirmLabel: "保存" }))} />
    </>
  );
}

describe("DialogProvider", () => {
  it("confirm() 返回 Promise<boolean>，文案原样显示", async () => {
    results.length = 0;
    view = createUiMount();
    await view.render(<Buttons />);
    await clickEl(view.container.querySelector("#c"));
    expect(dialogByTitle("拆开合并卡片").textContent).toContain("把这道题从题库的合并卡片里拆出来？");
    await confirmIn("拆开合并卡片");
    await clickEl(view.container.querySelector("#c"));
    await cancelIn("拆开合并卡片");
    await flushMotion();
    expect(results).toEqual([true, false]);
    expect(queryDialog("拆开合并卡片")).toBeNull();
  });

  it("prompt() 提交返回文字、取消返回 null", async () => {
    results.length = 0;
    view = createUiMount();
    await view.render(<Buttons />);
    await clickEl(view.container.querySelector("#p"));
    await submitPrompt("新建文件夹名称", "第一单元");
    await clickEl(view.container.querySelector("#p"));
    await cancelIn("新建文件夹名称");
    expect(results).toEqual(["第一单元", null]);
  });

  it("没有 Provider 时给出明确的错误", async () => {
    view = createUiMount({ providers: false });
    await expect(view.render(<Buttons />)).rejects.toThrow(/DialogProvider/);
  });

  it("连续排队的同类请求不共享内部状态：第二个显示自己的默认值", async () => {
    results.length = 0;
    view = createUiMount();
    await view.render(<TwoPrompts />);
    await clickEl(view.container.querySelector("#p1"));
    // 第二个请求在第一个还开着的时候就排进队列——之间 `open` 不会变成 false，考验的正是这种情况。
    await clickEl(view.container.querySelector("#p2"));
    const first = dialogByTitle("重命名文件夹");
    expect(first.querySelector<HTMLInputElement>("[data-dialog-input]")!.value).toBe("七年级");
    await cancelIn("重命名文件夹");
    const second = dialogByTitle("重命名文件夹");
    expect(second.querySelector<HTMLInputElement>("[data-dialog-input]")!.value).toBe("八年级");
    await cancelIn("重命名文件夹");
    expect(results).toEqual([null, null]);
  });

  it("双击确认键：连续两次点击不会连带吞掉下一个排队请求", async () => {
    results.length = 0;
    view = createUiMount();
    await view.render(<TwoPrompts />);
    await clickEl(view.container.querySelector("#p1"));
    // 第二个请求排进队列，等第一个被回答后才轮到它。
    await clickEl(view.container.querySelector("#p2"));
    const first = dialogByTitle("重命名文件夹");
    const confirmButton = first.querySelector<HTMLButtonElement>("[data-dialog-confirm]")!;
    // 同一个 act() 里连续点两次：两次 click 事件在同一轮事件循环里先后触发，之间来不及重渲染，
    // 复现"两次 settle() 都看到同一个 current、切掉队首两项"的场景。
    await act(async () => {
      confirmButton.click();
      confirmButton.click();
    });
    // 修复前：第二个请求被那多出来的一次 slice(1) 连带丢弃，队列直接清空、对话框不再出现。
    const second = dialogByTitle("重命名文件夹");
    expect(second.querySelector<HTMLInputElement>("[data-dialog-input]")!.value).toBe("八年级");
    await cancelIn("重命名文件夹");
    expect(results).toEqual(["七年级", null]);
  });
});
