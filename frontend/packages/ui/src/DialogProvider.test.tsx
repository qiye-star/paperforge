// @vitest-environment happy-dom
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
});
