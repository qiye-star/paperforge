// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";

import type { QuotaStatus } from "@jianti/api-client";

import { QuotaPanel } from "./QuotaPanel";
import { quotaPeriod } from "./testFixtures";

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
});

async function render(status: QuotaStatus | undefined, isError = false) {
  await act(async () => {
    root.render(<QuotaPanel status={status} isError={isError} />);
  });
}

describe("QuotaPanel", () => {
  it("租户没有配额时整块不显示", async () => {
    await render({ quotas: [] });
    expect(container.innerHTML).toBe("");
    await render(undefined);
    expect(container.innerHTML).toBe("");
  });

  it("有上限的指标显示进度条，无上限的写「不限」且没有进度条", async () => {
    await render({ quotas: [quotaPeriod()] });
    const pages = container.querySelector('[data-limit="maxPages"]');
    expect(pages?.textContent).toContain("40 / 100 页");
    const bar = pages?.querySelector<HTMLElement>(".progress > span");
    expect(bar?.style.width).toBe("40%");

    const variations = container.querySelector('[data-limit="maxVariations"]');
    expect(variations?.textContent).toContain("3 / 不限");
    expect(variations?.querySelector(".progress")).toBeNull();
  });

  it("日额度排在月额度前面，并标出超限策略", async () => {
    await render({ quotas: [quotaPeriod({ period: "month" }), quotaPeriod({ period: "day", onExceed: "warn" })] });
    const periods = [...container.querySelectorAll(".quota-period")];
    expect(periods.map((node) => node.getAttribute("data-period"))).toEqual(["day", "month"]);
    expect(periods[0]?.textContent).toContain("每日额度");
    expect(periods[0]?.textContent).toContain("超出仅提醒");
    expect(periods[1]?.textContent).toContain("超出即暂停");
    expect(periods[1]?.textContent).toContain("北京时间 10月1日 00:00 重置");
  });

  it("有阻断性超限时显示用尽横幅，并把那一行标红（limitName 是服务端字段名）", async () => {
    await render({
      quotas: [
        quotaPeriod({
          used: { pages: 120, variations: 0, inputTokens: 0, outputTokens: 0 },
          breaches: [{ limitName: "max_pages", used: 120, limit: 100, blocking: true }],
        }),
      ],
    });
    const banner = container.querySelector(".quota-banner.blocking");
    expect(banner?.textContent).toContain("本校平台模型额度已用尽，请联系学校管理员或平台运营");
    expect(banner?.getAttribute("role")).toBe("alert");
    const row = container.querySelector('[data-limit="maxPages"]');
    expect(row?.className).toContain("over");
    expect(row?.className).toContain("blocking");
    expect(row?.querySelector<HTMLElement>(".progress > span")?.style.width).toBe("100%");
  });

  it("只有提醒型超限时不说「用尽」", async () => {
    await render({
      quotas: [
        quotaPeriod({
          onExceed: "warn",
          used: { pages: 120, variations: 0, inputTokens: 0, outputTokens: 0 },
          breaches: [{ limitName: "max_pages", used: 120, limit: 100, blocking: false }],
        }),
      ],
    });
    expect(container.querySelector(".quota-banner.blocking")).toBeNull();
    expect(container.querySelector(".quota-banner")?.textContent).toContain("超过提醒线");
    expect(container.textContent).not.toContain("用尽");
  });

  it("读取失败时给一句中性说明", async () => {
    await render(undefined, true);
    expect(container.textContent).toContain("暂时无法读取本校的平台模型额度");
  });
});
