// @vitest-environment happy-dom
/** `downloadCsv`：Blob URL 不能在点击后立刻撤销（Firefox 会下载落空），要等 ≥ 1 秒。 */
import { afterEach, describe, expect, it, vi } from "vitest";

import { CSV_URL_REVOKE_DELAY_MS, downloadCsv } from "./csvFiles";

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("downloadCsv", () => {
  it("clicks a hidden link and revokes the Blob URL only after the delay", () => {
    vi.useFakeTimers();
    const create = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:csv-1");
    const revoke = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => undefined);
    const click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => undefined);

    downloadCsv("初始密码.csv", "﻿学号\r\n");

    expect(create).toHaveBeenCalledTimes(1);
    expect(click).toHaveBeenCalledTimes(1);
    expect(document.querySelector("a[download]")).toBeNull();
    expect(CSV_URL_REVOKE_DELAY_MS).toBeGreaterThanOrEqual(1000);

    vi.advanceTimersByTime(999);
    expect(revoke).not.toHaveBeenCalled();
    vi.advanceTimersByTime(CSV_URL_REVOKE_DELAY_MS);
    expect(revoke).toHaveBeenCalledWith("blob:csv-1");
  });
});
