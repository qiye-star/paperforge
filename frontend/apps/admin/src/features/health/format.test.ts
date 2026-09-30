import { describe, expect, it } from "vitest";

import {
  formatBytes,
  formatDuration,
  formatPercent,
  formatRelative,
  keyMetricLines,
  statusStyle,
  testStatusLabel,
  workerLabel,
} from "./format";

describe("statusStyle", () => {
  it("只有 down 是红圈（attention）；degraded 琥珀；ok 绿勾", () => {
    expect(statusStyle("down")).toMatchObject({ kind: "attention", tone: "down", label: "需要运营处理" });
    expect(statusStyle("degraded")).toMatchObject({ kind: "notice", tone: "degraded" });
    expect(statusStyle("ok")).toMatchObject({ kind: "done", tone: "ok" });
  });
  it("未知状态按降级处理，不亮红圈也不显示正常", () => {
    expect(statusStyle("weird" as never).kind).toBe("notice");
  });
});

describe("formatters", () => {
  it("字节 → GB/MB", () => {
    expect(formatBytes(0)).toBe("0 B");
    expect(formatBytes(5 * 1024 ** 2)).toBe("5.0 MB");
    expect(formatBytes(1.5 * 1024 ** 3)).toBe("1.5 GB");
    expect(formatBytes(250 * 1024 ** 3)).toBe("250 GB");
    expect(formatBytes(null)).toBe("—");
    expect(formatBytes(-1)).toBe("—");
  });
  it("百分数", () => {
    expect(formatPercent(42.5)).toBe("42.5%");
    expect(formatPercent(10)).toBe("10%");
    expect(formatPercent(undefined)).toBe("—");
  });
  it("时长与相对时间", () => {
    expect(formatDuration(45)).toBe("45 秒");
    expect(formatDuration(600)).toBe("10 分钟");
    expect(formatDuration(3 * 3600 + 300)).toBe("3 小时 5 分");
    expect(formatDuration(2 * 86400 + 5)).toBe("2 天");
    const now = Date.parse("2026-09-30T12:00:00Z");
    expect(formatRelative("2026-09-30T11:55:00Z", now)).toBe("5 分钟前");
    expect(formatRelative("2026-09-30T11:59:59Z", now)).toBe("刚刚");
    expect(formatRelative(null, now)).toBe("—");
    expect(formatRelative("nope", now)).toBe("—");
  });
  it("worker 与测试状态文案", () => {
    expect(workerLabel(true)).toBe("存活");
    expect(workerLabel(false)).toBe("无心跳");
    expect(workerLabel(null)).toBe("未知");
    expect(testStatusLabel(null)).toBe("未测试");
    expect(testStatusLabel("failed")).toBe("失败");
  });
  it("磁盘卡指标行", () => {
    const lines = keyMetricLines("disk", { freeBytes: 2 * 1024 ** 3, totalBytes: 10 * 1024 ** 3, freePercent: 20 });
    expect(lines.map((l) => l.value)).toEqual(["2.0 GB", "10.0 GB", "20%"]);
  });
});
