// node --test tools/ui-audit/audit.test.mjs（在 frontend/ 下）。测颜色数学、底色合成与「谁盖住谁」的判定；
// 依赖真实布局的部分（getBoundingClientRect / elementFromPoint）靠 T16 的真实页面。
// happy-dom 不是 tools/ 自己的依赖，frontend/node_modules 里解析不到它（Node 的 ESM 解析不认 NODE_PATH）；
// packages/ui 已经装了同一个版本（走 vitest + happy-dom），直接从它的 node_modules 相对导入，不必再装一份——
// 见 README「运行测试」一节。
import assert from "node:assert/strict";
import fs from "node:fs";
import { test } from "node:test";
import { Window } from "../../packages/ui/node_modules/happy-dom/lib/index.js";

const window = new Window();
window.eval(fs.readFileSync(new URL("./audit.js", import.meta.url), "utf8"));
const { parseColor, blend, contrast, compositeBackdrops, coveringControl } = window.__uiAudit.helpers;

const near = (actual, expected, tolerance = 1) => {
  for (const key of ["r", "g", "b"]) assert.ok(Math.abs(actual[key] - expected[key]) <= tolerance, `${key}: ${actual[key]} vs ${expected[key]}`);
  if (expected.a !== undefined) assert.ok(Math.abs(actual.a - expected.a) < 0.005, `a: ${actual.a} vs ${expected.a}`);
};

test("对比度：黑白 21:1，藏青对白 ≥ 4.5", () => {
  assert.equal(contrast({ r: 0, g: 0, b: 0 }, { r: 255, g: 255, b: 255 }).toFixed(0), "21");
  assert.ok(contrast({ r: 30, g: 79, b: 145 }, { r: 255, g: 255, b: 255 }) > 4.5);
});

test("半透明叠加与颜色解析", () => {
  const glass = parseColor("rgba(255, 255, 255, 0.56)");
  const mixed = blend(glass, { r: 15, g: 17, b: 21, a: 1 });
  assert.ok(mixed.r > 140 && mixed.r < 150);
  // 旧实现把 transparent 当成「认不出」返回 null；现在认不出的格式会被报成发现，所以 transparent 必须明确是全透明。
  near(parseColor("transparent"), { r: 0, g: 0, b: 0, a: 0 });
});

test("颜色解析：Chrome 计算样式里会出现的各种写法", () => {
  near(parseColor("rgb(185, 191, 200)"), { r: 185, g: 191, b: 200, a: 1 });
  near(parseColor("rgb(10 20 30 / 0.5)"), { r: 10, g: 20, b: 30, a: 0.5 });
  near(parseColor("rgb(none 50% 100%)"), { r: 0, g: 127.5, b: 255, a: 1 });
  // color-mix(in srgb, …) 的结果
  near(parseColor("color(srgb 0.0901961 0.101961 0.121569 / 0.92)"), { r: 23, g: 26, b: 31, a: 0.92 });
  near(parseColor("color(srgb 1 1 1)"), { r: 255, g: 255, b: 255, a: 1 });
  near(parseColor("color(srgb-linear 1 0 0)"), { r: 255, g: 0, b: 0 });
  near(parseColor("color(display-p3 1 1 1)"), { r: 255, g: 255, b: 255 });
  // color-mix(in oklab / oklch, …) 的结果
  near(parseColor("oklab(1 0 0)"), { r: 255, g: 255, b: 255, a: 1 });
  near(parseColor("oklab(0 0 0 / 0.3)"), { r: 0, g: 0, b: 0, a: 0.3 });
  near(parseColor("oklab(0.627955 0.224863 0.125846)"), { r: 255, g: 0, b: 0 }, 2);
  near(parseColor("oklch(0.627955 0.257683 29.2339)"), { r: 255, g: 0, b: 0 }, 2);
  near(parseColor("oklch(0.627955 0.257683 29.2339deg)"), { r: 255, g: 0, b: 0 }, 2);
  assert.equal(parseColor("lab(50 20 30)"), null, "不支持的颜色空间返回 null，由调用方报「无法解析」");
  assert.equal(parseColor("none"), null);
});

test("审核台题框上的节简称：color(srgb …) 的深色底块不能被当成透明（旧的 1.00:1 假阳性）", () => {
  const chip = parseColor("color(srgb 0.0901961 0.101961 0.121569 / 0.92)");
  const label = { ...parseColor("rgb(185, 191, 200)"), glass: false };
  const [bg] = compositeBackdrops([{ ...chip, glass: false }, label], []);
  const text = parseColor("rgb(185, 191, 200)");
  assert.ok(contrast(text, bg) > 4.5, `实际 ${contrast(text, bg).toFixed(2)}`);
});

test("底色合成：不透明底、磨砂、一路半透明三种情况", () => {
  const bases = [{ r: 15, g: 17, b: 21, a: 1 }, { r: 23, g: 26, b: 31, a: 1 }, { r: 33, g: 60, b: 100, a: 1 }];
  const opaque = { r: 255, g: 255, b: 255, a: 1, glass: false };
  // 不透明底、中间没有磨砂：只有这一种底
  assert.equal(compositeBackdrops([opaque], bases).length, 1);
  near(compositeBackdrops([{ r: 0, g: 0, b: 0, a: 0.5, glass: false }, opaque], bases)[0], { r: 127.5, g: 127.5, b: 127.5, a: 1 });
  // 中间有磨砂层：祖先的不透明底之外，再算上全部「最不利的底」
  const glass = { r: 23, g: 26, b: 31, a: 0.52, glass: true };
  const withGlass = compositeBackdrops([glass, { r: 15, g: 17, b: 21, a: 1, glass: false }], bases);
  assert.equal(withGlass.length, 1 + bases.length);
  near(withGlass[3], blend(glass, bases[2]));
  // 一路半透明、没碰到不透明底：在每个候选上各叠一次
  assert.equal(compositeBackdrops([{ r: 0, g: 0, b: 0, a: 0.2, glass: false }], bases).length, bases.length);
});

test("控件重叠：模态层盖住背后的页面不算，同一层里互相压住才算", () => {
  const { document } = window;
  document.body.innerHTML = `
    <main><button id="behind">页面上的按钮</button><a id="link" href="/x">链接</a></main>
    <div class="ui-sheet-scrim" id="scrim"></div>
    <aside class="ui-sheet" role="dialog" id="sheet"><button id="inside">面板里的按钮</button><textarea id="field"></textarea></aside>
    <section id="plain"><button id="other">另一个按钮</button></section>`;
  const $ = (id) => document.getElementById(id);
  assert.equal(coveringControl($("behind"), $("field")), null, "被面板里的控件盖住：背后的页面，不算");
  assert.equal(coveringControl($("behind"), $("scrim")), null, "被遮罩盖住：不算");
  assert.equal(coveringControl($("inside"), $("field")), $("field"), "面板里两个控件互相压住：算");
  assert.equal(coveringControl($("link"), $("other")), $("other"), "页面上两个控件互相压住：算");
  assert.equal(coveringControl($("link"), $("link")), null, "命中自己：不算");
  assert.equal(coveringControl($("link"), null), null);
});
