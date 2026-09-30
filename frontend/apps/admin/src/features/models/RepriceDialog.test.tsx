// @vitest-environment happy-dom
/**
 * 「重算历史用量」对话框：演练 → 展示行数与新旧合计 → 第二次显式点击「确认应用」才写；
 * 改日期作废演练；服务端中止时给琥珀提示且没有「确认应用」。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createElement } from "react";

import { clickEl, createUiMount, dialogByTitle, flushMotion, typeValue, type UiMounted } from "@jianti/ui/test-utils";
import { ApiError, type RepriceRequest, type RepriceResult } from "@jianti/api-client";

import { RepriceDialog } from "./RepriceDialog";
import { makeProfile } from "./testFixtures";

let mounted: UiMounted;
const profile = makeProfile();

beforeEach(() => {
  mounted = createUiMount();
});

afterEach(async () => {
  await mounted.unmount();
});

const result = (over: Partial<RepriceResult> = {}): RepriceResult => ({
  rowCount: 12,
  oldTotalCny: 10,
  newTotalCny: 12.5,
  applied: false,
  abortedReason: null,
  ...over,
});

async function open(run: (id: string, body: RepriceRequest) => Promise<RepriceResult>) {
  await mounted.render(createElement(RepriceDialog, { profile, onClose: vi.fn(), run }));
  await flushMotion();
}

const dialog = () => dialogByTitle("重算历史用量");
const button = (text: string) =>
  [...dialog().querySelectorAll("button")].find((node) => node.textContent?.includes(text)) as HTMLButtonElement | undefined;
const hasButton = (text: string) => button(text) !== undefined;

describe("重算历史用量", () => {
  it("演练不写库；演练后才出现「确认应用」，再点一次才发 apply=true", async () => {
    const run = vi
      .fn<(id: string, body: RepriceRequest) => Promise<RepriceResult>>()
      .mockResolvedValueOnce(result())
      .mockResolvedValueOnce(result({ applied: true }));
    await open(run);

    expect(hasButton("确认应用")).toBe(false);
    await typeValue(dialog().querySelector('input[name="from"]'), "2026-09-01");
    await typeValue(dialog().querySelector('input[name="to"]'), "2026-09-30");
    await clickEl(button("演练"));

    expect(run).toHaveBeenCalledTimes(1);
    expect(run).toHaveBeenLastCalledWith(profile.id, { from: "2026-09-01", to: "2026-09-30", apply: false });
    const summary = dialog().querySelector(".reprice-summary")!;
    expect(summary.textContent).toContain("12 条");
    expect(summary.textContent).toContain("¥10.00");
    expect(summary.textContent).toContain("¥12.50");
    expect(summary.textContent).toContain("¥2.50");
    expect(dialog().textContent).toContain("这只是演练，还没有改动任何数据");

    await clickEl(button("确认应用"));
    expect(run).toHaveBeenCalledTimes(2);
    expect(run).toHaveBeenLastCalledWith(profile.id, { from: "2026-09-01", to: "2026-09-30", apply: true });
    expect(dialog().textContent).toContain("已按当前单价改写 12 条记录");
    expect(hasButton("确认应用")).toBe(false);
  });

  it("演练之后改日期，演练结果作废，「确认应用」消失", async () => {
    const run = vi.fn().mockResolvedValue(result());
    await open(run);
    await clickEl(button("演练"));
    expect(hasButton("确认应用")).toBe(true);

    await typeValue(dialog().querySelector('input[name="to"]'), "2026-09-15");
    expect(hasButton("确认应用")).toBe(false);
    expect(dialog().querySelector(".reprice-summary")).toBeNull();
  });

  it("服务端中止：琥珀提示、不给应用", async () => {
    const run = vi
      .fn()
      .mockResolvedValue(result({ rowCount: 200_000, oldTotalCny: null, newTotalCny: null, abortedReason: "命中行数超过上限 100000" }));
    await open(run);
    await clickEl(button("演练"));

    const notice = dialog().querySelector(".reprice-notice")!;
    expect(notice.textContent).toContain("已中止，没有改动任何数据");
    expect(notice.textContent).toContain("命中行数超过上限 100000");
    expect(hasButton("确认应用")).toBe(false);
    expect(dialog().querySelector(".reprice-summary")).toBeNull();
  });

  it("没有命中记录时不给应用", async () => {
    await open(vi.fn().mockResolvedValue(result({ rowCount: 0, oldTotalCny: 0, newTotalCny: 0 })));
    await clickEl(button("演练"));
    expect(dialog().textContent).toContain("无需重算");
    expect(hasButton("确认应用")).toBe(false);
  });

  it("开始日期晚于结束日期时不能演练", async () => {
    const run = vi.fn();
    await open(run);
    await typeValue(dialog().querySelector('input[name="from"]'), "2026-09-30");
    await typeValue(dialog().querySelector('input[name="to"]'), "2026-09-01");
    expect(dialog().textContent).toContain("开始日期不能晚于结束日期");
    expect(button("演练")!.disabled).toBe(true);
    expect(run).not.toHaveBeenCalled();
  });

  it("应用失败按错误码提示，演练结果仍在、可再点确认", async () => {
    const run = vi
      .fn<(id: string, body: RepriceRequest) => Promise<RepriceResult>>()
      .mockResolvedValueOnce(result())
      .mockRejectedValueOnce(new ApiError("not_found", 404, "x", {}))
      .mockResolvedValueOnce(result({ applied: true }));
    await open(run);
    await clickEl(button("演练"));
    await clickEl(button("确认应用"));

    expect(dialog().querySelector('[role="alert"]')?.textContent).toContain("这条模型配置不存在");
    expect(hasButton("确认应用")).toBe(true);
    await clickEl(button("确认应用"));
    expect(dialog().textContent).toContain("已按当前单价改写 12 条记录");
  });
});
