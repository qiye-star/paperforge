// node --test tools/ui-audit/audit.test.mjs（在 frontend/ 下）。只测颜色数学，DOM 检查靠 T16 的真实页面。
// happy-dom 不是 tools/ 自己的依赖，frontend/node_modules 里解析不到它（Node 的 ESM 解析不认 NODE_PATH）；
// packages/ui 已经装了同一个版本（走 vitest + happy-dom），直接从它的 node_modules 相对导入，不必再装一份——
// 见 README「运行测试」一节。
import assert from "node:assert/strict";
import fs from "node:fs";
import { test } from "node:test";
import { Window } from "../../packages/ui/node_modules/happy-dom/lib/index.js";

const window = new Window();
window.eval(fs.readFileSync(new URL("./audit.js", import.meta.url), "utf8"));
const { parseColor, blend, contrast } = window.__uiAudit.helpers;

test("对比度：黑白 21:1，藏青对白 ≥ 4.5", () => {
  assert.equal(contrast({ r: 0, g: 0, b: 0 }, { r: 255, g: 255, b: 255 }).toFixed(0), "21");
  assert.ok(contrast({ r: 30, g: 79, b: 145 }, { r: 255, g: 255, b: 255 }) > 4.5);
});

test("半透明叠加与颜色解析", () => {
  const glass = parseColor("rgba(255, 255, 255, 0.56)");
  const mixed = blend(glass, { r: 15, g: 17, b: 21, a: 1 });
  assert.ok(mixed.r > 140 && mixed.r < 150);
  assert.equal(parseColor("transparent"), null);
});
