/**
 * v1 预设跨语言黄金测试（阶段 14 D3，E4）。
 *
 * `backend/.../papers/preset_v1.json` 是后端 `jianti-admin seed-paper-presets` 播种 v1 的数据源，
 * 必须与本包冻结的 `PAPER_PRESETS` 逐字段一致——任何一边改了预设常量而没重新生成 JSON，
 * 本测试（前端）与 `tests/unit/test_paper_preset_v1_json.py`（后端）就会失败。
 *
 * 重新生成：`pnpm --filter @jianti/domain dump:paper-presets`（本文件在 `UPDATE_PRESET_JSON=1`
 * 时改为写文件，而不是断言）。
 */
import { readFileSync, writeFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

import { PAPER_PRESETS } from "./paper-presets";

const FIXTURE = new URL(
  "../../../../../backend/packages/jianti-domains/src/jianti_domains/papers/preset_v1.json",
  import.meta.url,
);

describe("preset_v1.json", () => {
  if (process.env.UPDATE_PRESET_JSON === "1") {
    it("重新生成 preset_v1.json", () => {
      const text = `${JSON.stringify({ version: 1, presets: PAPER_PRESETS }, null, 2)}\n`;
      writeFileSync(FIXTURE, text, "utf-8");
    });
    return;
  }

  it("深度等于前端冻结的 PAPER_PRESETS", () => {
    const fixture = JSON.parse(readFileSync(FIXTURE, "utf-8")) as { version: number; presets: unknown };
    expect(fixture.version).toBe(1);
    expect(fixture.presets).toEqual(JSON.parse(JSON.stringify(PAPER_PRESETS)));
  });
});
