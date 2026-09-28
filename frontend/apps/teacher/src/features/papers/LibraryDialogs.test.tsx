// @vitest-environment happy-dom
/**
 * 卷库的两个页内对话框（Task 14，事实 17：不用 `window.prompt`）：打开时焦点进输入框、Esc 关闭、
 * 关闭后焦点归还触发按钮；提交只交出用户选定的值，不自己发请求。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, useState } from "react";

import { expectSelectValue, findSelect, pickOption, readOptions } from "@jianti/ui/test-utils";

import { buttonByText, click, createMount, typeInto, type Mounted } from "../settings/shared/domTestUtils";
import { MoveDialog } from "./MoveDialog";
import { NameDialog } from "./NameDialog";

let mounted: Mounted;

beforeEach(() => {
  mounted = createMount();
});

afterEach(async () => {
  await mounted.unmount();
});

async function pressEscape(): Promise<void> {
  await act(async () => {
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  });
}

function NameHarness({ onSubmit }: { onSubmit: (value: string) => void }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button type="button" onClick={() => setOpen(true)}>
        打开
      </button>
      {open && (
        <NameDialog
          title="重命名试卷"
          label="试卷名称"
          initialValue="旧名字"
          submitLabel="保存"
          maxLength={120}
          onSubmit={(value) => {
            onSubmit(value);
            setOpen(false);
          }}
          onCancel={() => setOpen(false)}
        />
      )}
    </>
  );
}

describe("NameDialog", () => {
  it("打开时焦点进输入框（带初值），Esc 关闭后焦点回到触发按钮", async () => {
    await mounted.render(<NameHarness onSubmit={() => undefined} />);
    const trigger = buttonByText(mounted.container, "打开")!;
    trigger.focus();
    await click(trigger);

    const dialog = mounted.container.querySelector('[role="dialog"]');
    expect(dialog?.getAttribute("aria-modal")).toBe("true");
    const input = dialog!.querySelector("input")!;
    expect(input.value).toBe("旧名字");
    expect(document.activeElement).toBe(input);

    await pressEscape();
    expect(mounted.container.querySelector('[role="dialog"]')).toBeNull();
    expect(document.activeElement).toBe(trigger);
  });

  it("提交 trim 后的值；空白时提交按钮不可用", async () => {
    const onSubmit = vi.fn();
    await mounted.render(<NameHarness onSubmit={onSubmit} />);
    await click(buttonByText(mounted.container, "打开"));
    const input = mounted.container.querySelector<HTMLInputElement>('[role="dialog"] input')!;

    await typeInto(input, "   ");
    expect(buttonByText(mounted.container, "保存")?.disabled).toBe(true);

    await typeInto(input, "  新名字 ");
    await click(buttonByText(mounted.container, "保存"));
    expect(onSubmit).toHaveBeenCalledWith("新名字");
  });

  it("显示调用方给的错误，pending 时按钮不可用", async () => {
    await mounted.render(
      <NameDialog title="新建文件夹" label="文件夹名称" initialValue="" submitLabel="新建" maxLength={80}
        pending error="已有同名的文件夹或模板" onSubmit={() => undefined} onCancel={() => undefined} />,
    );
    expect(mounted.container.querySelector('[role="alert"]')?.textContent).toBe("已有同名的文件夹或模板");
    expect(buttonByText(mounted.container, "新建")?.disabled).toBe(true);
    expect(mounted.container.querySelector("input")?.maxLength).toBe(80);
  });
});

describe("MoveDialog", () => {
  const options = [
    { id: null, label: "未归档" },
    { id: "f-1", label: "九年级上" },
    { id: "f-2", label: "九年级上 / 单元测试" },
  ];

  it("焦点进下拉框，默认选中当前位置；没改位置时不能提交", async () => {
    await mounted.render(
      <MoveDialog title="移动试卷" options={options} currentId="f-1" onSubmit={() => undefined} onCancel={() => undefined} />,
    );
    // 09c：原生 <select> 换成 `@jianti/ui` 的 Select（按钮 + 列表框），按选项文字读 / 选。
    const select = findSelect("移动到", mounted.container.querySelector('[role="dialog"]')!);
    expect(document.activeElement).toBe(select);
    expectSelectValue(select, "九年级上");
    expect(await readOptions(select)).toEqual(["未归档", "九年级上", "九年级上 / 单元测试"]);
    expect(buttonByText(mounted.container, "移动")?.disabled).toBe(true);
  });

  it("选「未归档」提交 null，选文件夹提交 id", async () => {
    const onSubmit = vi.fn();
    await mounted.render(
      <MoveDialog title="移动试卷" options={options} currentId="f-1" onSubmit={onSubmit} onCancel={() => undefined} />,
    );
    const select = findSelect("移动到", mounted.container.querySelector('[role="dialog"]')!);
    await pickOption(select, "未归档");
    await click(buttonByText(mounted.container, "移动"));
    expect(onSubmit).toHaveBeenLastCalledWith(null);

    await pickOption(select, "九年级上 / 单元测试");
    await click(buttonByText(mounted.container, "移动"));
    expect(onSubmit).toHaveBeenLastCalledWith("f-2");
  });

  it("Esc 与「取消」都调 onCancel", async () => {
    const onCancel = vi.fn();
    await mounted.render(
      <MoveDialog title="移动试卷" options={options} currentId={null} onSubmit={() => undefined} onCancel={onCancel} />,
    );
    await pressEscape();
    await click(buttonByText(mounted.container, "取消"));
    expect(onCancel).toHaveBeenCalledTimes(2);
  });
});
