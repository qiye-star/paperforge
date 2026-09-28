// @vitest-environment happy-dom
import { act, useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { Select, type SelectOption } from "./Select";
import { $body, clickEl, createUiMount, expectSelectValue, findSelect, flushMotion, keyOn, pickOption, readOptions, typeValue, type UiMounted } from "./test-utils";

const TYPES: SelectOption[] = [
  { value: "all", label: "全部" },
  { value: "single", label: "单选题", dot: "--c-blue" },
  { value: "multiple", label: "多选题", dot: "--c-violet" },
  { value: "fill", label: "填空题", disabled: true },
  { value: "answer", label: "解答题" },
];

let view: UiMounted | null = null;
afterEach(async () => {
  await view?.unmount();
  view = null;
});

function Controlled({ onChange = vi.fn(), options = TYPES, ...rest }: Partial<React.ComponentProps<typeof Select>>) {
  const [value, setValue] = useState<string | null>("all");
  return (
    <Select
      value={value}
      options={options}
      variant="pill"
      label="题型"
      onChange={(next) => { setValue(next); onChange(next); }}
      {...rest}
    />
  );
}

describe("Select", () => {
  it("按钮带 listbox 语义；pill 显示「题型：全部」且未筛选时不高亮", async () => {
    view = createUiMount();
    await view.render(<Controlled />);
    const trigger = findSelect("题型");
    expect(trigger.getAttribute("aria-haspopup")).toBe("listbox");
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
    expect(trigger.textContent).toContain("题型");
    expectSelectValue(trigger, "全部");
    expect(trigger.classList.contains("active")).toBe(false);
  });

  it("点击打开列表（挂在 body）、选中项打勾、选了非默认值后高亮", async () => {
    const onChange = vi.fn();
    view = createUiMount();
    await view.render(<Controlled onChange={onChange} />);
    const trigger = findSelect("题型");
    await clickEl(trigger);
    const list = $body('[role="listbox"]')!;
    expect(list).not.toBeNull();
    expect(view.container.contains(list)).toBe(false);
    expect(trigger.getAttribute("aria-controls")).toBe(list.id);
    expect(list.querySelector('[aria-selected="true"] .ui-select-label')?.textContent).toBe("全部");
    await pickOption(trigger, "多选题");
    expect(onChange).toHaveBeenCalledWith("multiple");
    await flushMotion();
    expect($body('[role="listbox"]')).toBeNull();
    expectSelectValue(trigger, "多选题");
    expect(trigger.classList.contains("active")).toBe(true);
    expect(document.activeElement).toBe(trigger);
  });

  it("键盘：↓ 打开、↑↓ 跳过禁用项、Home/End、Enter 选中、Esc 关闭并还焦点", async () => {
    const onChange = vi.fn();
    view = createUiMount();
    await view.render(<Controlled onChange={onChange} />);
    const trigger = findSelect("题型");
    trigger.focus();
    await keyOn(trigger, "ArrowDown");
    const list = $body('[role="listbox"]')!;
    const active = () => document.getElementById(list.getAttribute("aria-activedescendant") ?? "")?.querySelector(".ui-select-label")?.textContent;
    expect(active()).toBe("全部");
    await keyOn(list, "ArrowDown");
    await keyOn(list, "ArrowDown");
    await keyOn(list, "ArrowDown");
    expect(active()).toBe("解答题"); // 跳过了禁用的「填空题」
    await keyOn(list, "Home");
    expect(active()).toBe("全部");
    await keyOn(list, "End");
    expect(active()).toBe("解答题");
    await keyOn(list, "Escape");
    await flushMotion();
    expect($body('[role="listbox"]')).toBeNull();
    expect(document.activeElement).toBe(trigger);
    expect(onChange).not.toHaveBeenCalled();
    await keyOn(trigger, "Enter");
    await keyOn($body('[role="listbox"]'), "ArrowDown");
    await keyOn($body('[role="listbox"]'), "Enter");
    expect(onChange).toHaveBeenCalledWith("single");
  });

  it("首字跳转按 label 首字符", async () => {
    view = createUiMount();
    await view.render(<Controlled />);
    const trigger = findSelect("题型");
    await clickEl(trigger);
    const list = $body('[role="listbox"]')!;
    await keyOn(list, "解");
    expect(document.getElementById(list.getAttribute("aria-activedescendant")!)?.textContent).toContain("解答题");
  });

  it("点列表外面关闭", async () => {
    view = createUiMount();
    await view.render(<Controlled />);
    await clickEl(findSelect("题型"));
    await act(async () => {
      document.body.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
    });
    await flushMotion();
    expect($body('[role="listbox"]')).toBeNull();
  });

  it("8 项及以上默认带搜索框；按 label 与 sub 过滤；没有匹配时给提示", async () => {
    const many: SelectOption[] = Array.from({ length: 9 }, (_, i) => ({ value: `d${i}`, label: `文档 ${i}`, sub: i === 4 ? "2021 · 浙江" : undefined }));
    view = createUiMount();
    await view.render(<Select value={null} options={many} placeholder="全部来源" onChange={vi.fn()} ariaLabel="来源" />);
    const trigger = findSelect("来源");
    expectSelectValue(trigger, "全部来源");
    await clickEl(trigger);
    const search = $body<HTMLInputElement>(".ui-select-search input")!;
    expect(document.activeElement).toBe(search);
    await typeValue(search, "浙江");
    expect(await readOptions(trigger)).toEqual(["文档 4"]);
    await clickEl(trigger);
    await typeValue($body(".ui-select-search input"), "没有这个");
    expect($body(".ui-select-empty")?.textContent).toBe("没有匹配的选项");
  });

  it("数量、分隔线、分组名、圆点", async () => {
    const grades: SelectOption[] = [
      { value: "all", label: "全部" },
      { value: "七年级", label: "七年级", count: 12 },
      { value: "__unset__", label: "未设置年级", count: 3, separatorBefore: true },
    ];
    view = createUiMount();
    await view.render(<Select value="all" options={grades} variant="pill" label="年级" onChange={vi.fn()} />);
    await clickEl(findSelect("年级"));
    const list = $body('[role="listbox"]')!;
    expect(list.querySelectorAll(".ui-select-count")[0]?.textContent).toBe("12");
    expect(list.querySelectorAll(".ui-select-sep")).toHaveLength(1);
  });

  it("name 存在时渲染隐藏 input；disabled 时打不开", async () => {
    view = createUiMount();
    await view.render(
      <form>
        <Select value="single" options={TYPES} name="type" onChange={vi.fn()} ariaLabel="题型" disabled />
      </form>,
    );
    expect(view.container.querySelector<HTMLInputElement>('input[type="hidden"][name="type"]')?.value).toBe("single");
    await clickEl(findSelect("题型"));
    expect($body('[role="listbox"]')).toBeNull();
  });

  it("外面包 <label> 时，按钮的名字含标签文字（与原结构兼容）", async () => {
    view = createUiMount();
    await view.render(
      <label>
        <span>学科</span>
        <Select value="数学" options={[{ value: "数学", label: "数学" }, { value: "语文", label: "语文" }]} onChange={vi.fn()} />
      </label>,
    );
    await pickOption("学科", "语文");
    expectSelectValue("学科", "数学"); // 非受控测试：值由调用方决定，这里没改
  });

  it("data 里的 data-* 属性挂到按钮上", async () => {
    view = createUiMount();
    await view.render(<Controlled data={{ "data-asset-role-select": "", "data-kind": "role" }} />);
    const trigger = findSelect("题型");
    expect(trigger.hasAttribute("data-asset-role-select")).toBe(true);
    expect(trigger.dataset.kind).toBe("role");
  });

  it("显示值带 title（窄栏里被省略号截断时能悬停看全）；没选时是占位文字", async () => {
    view = createUiMount();
    await view.render(<Controlled />);
    expect(findSelect("题型").querySelector(".ui-select-value")?.getAttribute("title")).toBe("全部");
    await pickOption(findSelect("题型"), "多选题");
    expect(findSelect("题型").querySelector(".ui-select-value")?.getAttribute("title")).toBe("多选题");
    await view.unmount();
    view = createUiMount();
    await view.render(<Select value={null} options={TYPES} placeholder="添加知识点" ariaLabel="知识点" onChange={vi.fn()} />);
    const empty = findSelect("知识点").querySelector(".ui-select-value");
    expect(empty?.classList.contains("placeholder")).toBe(true);
    expect(empty?.getAttribute("title")).toBe("添加知识点");
  });
});
