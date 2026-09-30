import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import type { SchoolMasteryCell } from "@jianti/api-client";

import {
  alignRow,
  beijingToday,
  distributionData,
  distributionIsEmpty,
  heatCellInfo,
  HEAT_LEVELS,
  heatLevelIndex,
  isWeakCell,
  lastDaysRange,
  rangeProblem,
  rangeQuery,
  rateText,
  shiftDays,
} from "./reportsModel";

function cell(patch: Partial<SchoolMasteryCell> = {}): SchoolMasteryCell {
  return { tag: "一次函数", rate: 0.85, earned: 17, maximum: 20, weak: false, ...patch };
}

describe("rateText：null 永远不是 0", () => {
  it("null / undefined / NaN 写「暂无数据」", () => {
    expect(rateText(null)).toBe("暂无数据");
    expect(rateText(undefined)).toBe("暂无数据");
    expect(rateText(Number.NaN)).toBe("暂无数据");
    expect(rateText(null, 0, "—")).toBe("—");
  });
  it("真实的 0 是 0%", () => {
    expect(rateText(0)).toBe("0%");
    expect(rateText(0, 0)).toBe("0%");
  });
  it("位数与去尾零", () => {
    expect(rateText(0.7234)).toBe("72.3%");
    expect(rateText(0.5)).toBe("50%");
    expect(rateText(0.555, 0)).toBe("56%");
    expect(rateText(1)).toBe("100%");
  });
});

describe("日期范围", () => {
  it("按北京日期取今天", () => {
    expect(beijingToday(new Date("2026-09-30T17:00:00Z"))).toBe("2026-10-01");
    expect(beijingToday(new Date("2026-09-30T15:59:00Z"))).toBe("2026-09-30");
  });
  it("shiftDays 跨月", () => {
    expect(shiftDays("2026-10-01", -1)).toBe("2026-09-30");
    expect(shiftDays("2026-03-01", -1)).toBe("2026-02-28");
  });
  it("近 N 天含今天共 N 个自然日", () => {
    expect(lastDaysRange(7, new Date("2026-09-30T04:00:00Z"))).toEqual({ from: "2026-09-24", to: "2026-09-30" });
  });
  it("rangeQuery：起止取当天首尾并带 +08:00；空与非法不进查询", () => {
    expect(rangeQuery({ from: "2026-09-01", to: "2026-09-30" })).toEqual({
      since: "2026-09-01T00:00:00+08:00",
      until: "2026-09-30T23:59:59.999+08:00",
    });
    expect(rangeQuery({ from: "", to: "2026-09-30" })).toEqual({ until: "2026-09-30T23:59:59.999+08:00" });
    expect(rangeQuery({ from: "2026/09/01", to: "" })).toEqual({});
  });
  it("rangeProblem：只有起止颠倒才算错", () => {
    expect(rangeProblem({ from: "2026-09-30", to: "2026-09-01" })).toBe("开始日期晚于结束日期");
    expect(rangeProblem({ from: "2026-09-01", to: "2026-09-01" })).toBeNull();
    expect(rangeProblem({ from: "", to: "2026-09-01" })).toBeNull();
  });
});

describe("heatLevelIndex：热力格分级（纯函数）", () => {
  it("null / NaN 不进任何一级", () => {
    expect(heatLevelIndex(null)).toBeNull();
    expect(heatLevelIndex(undefined)).toBeNull();
    expect(heatLevelIndex(Number.NaN)).toBeNull();
  });
  it("边界：下界含、上界不含", () => {
    expect(heatLevelIndex(0)).toBe(0);
    expect(heatLevelIndex(0.4999)).toBe(0);
    expect(heatLevelIndex(0.5)).toBe(1);
    expect(heatLevelIndex(0.6999)).toBe(1);
    expect(heatLevelIndex(0.7)).toBe(2);
    expect(heatLevelIndex(0.8)).toBe(3);
    expect(heatLevelIndex(0.9)).toBe(4);
    expect(heatLevelIndex(1)).toBe(4);
  });
  it("越界的比率夹到两端", () => {
    expect(heatLevelIndex(-0.2)).toBe(0);
    expect(heatLevelIndex(1.3)).toBe(4);
  });
});

describe("heatCellInfo", () => {
  it("无数据：empty，不带文字、不算薄弱，提示写「暂无数据」", () => {
    const info = heatCellInfo("八(1)班", cell({ rate: null, earned: 0, maximum: 0 }));
    expect(info).toMatchObject({ kind: "empty", level: null, label: "", weak: false });
    expect(info.title).toContain("暂无数据");
    expect(info.title).toContain("八(1)班");
  });
  it("真实的 0% 是有数据的最低一级并且薄弱，不是 empty", () => {
    const info = heatCellInfo("八(1)班", cell({ rate: 0, earned: 0, maximum: 12, weak: true }));
    expect(info).toMatchObject({ kind: "value", level: 0, label: "0%", weak: true });
  });
  it("低于阈值算薄弱（即使服务端 weak=false，按服务端阈值兜底）；达到阈值不算", () => {
    expect(heatCellInfo("班", cell({ rate: 0.69, weak: false }), 0.7).weak).toBe(true);
    expect(heatCellInfo("班", cell({ rate: 0.7, weak: false }), 0.7).weak).toBe(false);
    expect(heatCellInfo("班", cell({ rate: 0.75, weak: false }), 0.8).weak).toBe(true);
    expect(isWeakCell({ rate: 0.9, weak: true })).toBe(true);
    expect(isWeakCell({ rate: null, weak: true })).toBe(false);
  });
  it("提示里写明薄弱与得分", () => {
    const info = heatCellInfo("八(1)班", cell({ rate: 0.55, earned: 11, maximum: 20, weak: true }));
    expect(info.label).toBe("55%");
    expect(info.title).toContain("得 11 / 满 20 分");
    expect(info.title).toContain("需要任课教师关注");
  });
});

describe("alignRow：漏列补成无数据而不是 0", () => {
  it("按 tags 顺序取，缺的列 rate=null", () => {
    const row = alignRow(["B", "A", "C"], [cell({ tag: "A", rate: 0.9 }), cell({ tag: "B", rate: 0.4 })]);
    expect(row.map((item) => item.tag)).toEqual(["B", "A", "C"]);
    expect(row[2]).toMatchObject({ tag: "C", rate: null });
  });
});

describe("分布图数据", () => {
  const bucket = (lower: number, count: number) => ({ lower, upper: lower + 10, label: `${lower}-`, count });
  it("按下界排序；全 0 才算空", () => {
    expect(distributionData([bucket(60, 2), bucket(0, 1)]).map((d) => d.label)).toEqual(["0-", "60-"]);
    expect(distributionIsEmpty([bucket(0, 0), bucket(60, 0)])).toBe(true);
    expect(distributionIsEmpty([bucket(0, 0), bucket(60, 1)])).toBe(false);
  });
});

// ---- 色阶对比度：按 tokens.css 的真实令牌逐级验算 ----

function readTokens(): { light: Record<string, string>; dark: Record<string, string> } {
  const css = readFileSync(fileURLToPath(new URL("../../../../../packages/ui/src/styles/tokens.css", import.meta.url)), "utf8");
  const block = (start: string) => {
    const from = css.indexOf(start);
    const open = css.indexOf("{", from);
    return css.slice(open, css.indexOf("}", open));
  };
  const vars = (text: string) => {
    const out: Record<string, string> = {};
    for (const match of text.matchAll(/--([a-z0-9-]+):\s*(#[0-9A-Fa-f]{6})\b/g)) out[match[1]!] = match[2]!;
    return out;
  };
  return { light: vars(block(":root {")), dark: vars(block(':root[data-theme="dark"] {')) };
}

type Rgb = [number, number, number];
const toRgb = (hex: string): Rgb => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16)) as Rgb;
const linear = (channel: number) => {
  const value = channel / 255;
  return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
};
const luminance = ([r, g, b]: Rgb) => 0.2126 * linear(r) + 0.7152 * linear(g) + 0.0722 * linear(b);
const contrast = (a: Rgb, b: Rgb) => {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi! + 0.05) / (lo! + 0.05);
};
/** `color-mix(in srgb, fg mix%, bg)`：逐通道线性混合（sRGB 编码值）。 */
const mix = (fg: Rgb, bg: Rgb, percent: number): Rgb => fg.map((value, i) => value * (percent / 100) + bg[i]! * (1 - percent / 100)) as Rgb;

describe("热力图色阶：文字对背景 ≥ 4.5:1（浅色 / 深色两套令牌）", () => {
  const tokens = readTokens();
  for (const theme of ["light", "dark"] as const) {
    const t = tokens[theme];
    it(`${theme}：令牌读取完整`, () => {
      for (const name of ["primary", "surface", "text"]) expect(t[name], `${theme} --${name}`).toBeTruthy();
    });
    HEAT_LEVELS.forEach((spec, index) => {
      it(`${theme} L${index}（主色 ${spec.mix}% / 文字 ${spec.fg}）`, () => {
        const background = mix(toRgb(t.primary!), toRgb(t.surface!), spec.mix);
        const ratio = contrast(toRgb(t[spec.fg]!), background);
        expect(ratio).toBeGreaterThanOrEqual(4.5);
      });
    });
  }
  it("色阶占比严格递增，下界严格递增且首级从 0 起", () => {
    expect(HEAT_LEVELS[0]!.min).toBe(0);
    for (let i = 1; i < HEAT_LEVELS.length; i += 1) {
      expect(HEAT_LEVELS[i]!.mix).toBeGreaterThan(HEAT_LEVELS[i - 1]!.mix);
      expect(HEAT_LEVELS[i]!.min).toBeGreaterThan(HEAT_LEVELS[i - 1]!.min);
    }
  });
});
