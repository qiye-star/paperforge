// @vitest-environment happy-dom
/** `DefaultModelSelect`：只列已启用的本校共享 / 平台配置；教师看不到控件（docs/rebuild/10c §2.4）。 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createElement } from "react";

import type { ModelProfile } from "@jianti/api-client";

import { chooseOption, createMount, type Mounted } from "../shared/domTestUtils";
import { DefaultModelSelect } from "./DefaultModelSelect";
import { makeProfile } from "./testFixtures";

let mounted: Mounted;

beforeEach(() => {
  mounted = createMount();
});

afterEach(async () => {
  await mounted.unmount();
});

const PROFILES: ModelProfile[] = [
  makeProfile({ id: "platform-1", displayName: "平台 GPT", scope: "platform", canManage: false }),
  makeProfile({ id: "tenant-1", displayName: "本校 Qwen", scope: "tenant" }),
  makeProfile({ id: "tenant-off", displayName: "本校停用", scope: "tenant", enabled: false }),
  makeProfile({ id: "mine", displayName: "我的 Key", scope: "personal" }),
];

async function renderSelect(canEdit: boolean, defaultProfileId: string | null = null) {
  const onChange = vi.fn();
  await mounted.render(createElement(DefaultModelSelect, { profiles: PROFILES, defaultProfileId, canEdit, onChange }));
  return { onChange };
}

describe("学校管理员", () => {
  it("选项只有「不指定」+ 已启用的本校共享 / 平台配置", async () => {
    await renderSelect(true);
    const options = [...mounted.container.querySelectorAll("option")];
    expect(options.map((option) => option.value)).toEqual(["", "platform-1", "tenant-1"]);
    expect(options[0]?.textContent).toBe("不指定");
    expect(options[1]?.textContent).toBe("平台 GPT（平台提供）");
  });

  it("改选即回调；选「不指定」回调 null", async () => {
    const { onChange } = await renderSelect(true, "tenant-1");
    const select = mounted.container.querySelector("select");
    expect(select?.value).toBe("tenant-1");

    await chooseOption(select, "platform-1");
    expect(onChange).toHaveBeenLastCalledWith("platform-1");
    await chooseOption(select, "");
    expect(onChange).toHaveBeenLastCalledWith(null);
  });

  it("当前默认已停用时仍保留成一个不可选的选项", async () => {
    await renderSelect(true, "tenant-off");
    const stale = mounted.container.querySelector<HTMLOptionElement>('option[value="tenant-off"]');
    expect(stale?.disabled).toBe(true);
    expect(stale?.textContent).toContain("已停用");
  });
});

describe("教师", () => {
  it("没有任何控件；有默认时只给一行只读说明", async () => {
    await renderSelect(false, "tenant-1");
    expect(mounted.container.querySelector("select")).toBeNull();
    expect(mounted.container.textContent).toContain("全校默认模型：本校 Qwen");
  });

  it("没有默认时什么都不渲染", async () => {
    await renderSelect(false, null);
    expect(mounted.container.innerHTML).toBe("");
  });
});
