// 用法（仓库根）：node backend/tests/unit/golden/make_variation_golden.mjs
// 直接把 JSON 写到 backend/tests/unit/golden/variation_golden.json（UTF-8，无 BOM）——
// 不用 shell 重定向（`node ... > file`），Windows 控制台/PowerShell 默认编码会把中文
// payload 写成乱码或非 UTF-8，改成脚本内部 fs.writeFileSync(..., "utf8") 规避（见
// task-2-brief.md 与 implementer-common.md 的告诫）。
//
// 哈希：照抄 lib/variation-workflow.ts:variationSourceContentHash（该文件 import "server-only"，不能直接 import）。
// 归一化：照抄 lib/question-variations.ts:comparableStem（未导出）。两处都是一行，逐字复制，不改写。
// SVG：lib/question-diagrams.ts 没有任何 import，Node 24 原生剥离类型可以直接 import，
// 不用像上面两处那样手抄一份。
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { writeFileSync } from "node:fs";
import { parseQuestionDiagram, renderQuestionDiagramSvg } from "../../../../lib/question-diagrams.ts";

const hash = (p) => createHash("sha256").update(JSON.stringify(p)).digest("hex");
const comparableStem = (value) => value.normalize("NFKC").toLocaleLowerCase("zh-CN")
  .replace(/[\s，。！？；：、,.!?;:'"“”‘’（）()【】\[\]]+/g, "");

const payloads = [
  { id: "q1", type: "single", stem: "已知 $x^2=4$，求 $x$", options: [{ key: "A", content: "2" }, { key: "B", content: "-2" }],
    answer: "A", analysis: "开方得 $x=\\pm 2$。", tags: ["一元二次方程", "开方"], assets: [] },
  { id: "5d6f1c1e-8a4b-4c3e-9f0a-1b2c3d4e5f60", type: "fill", stem: "填空：___", options: [], answer: "3", analysis: "",
    tags: [], assets: ["documents/5d6f1c1e-8a4b-4c3e-9f0a-1b2c3d4e5f60/crops/q/a.jpg"] },
  { id: "q3", type: "answer", stem: "引号\"与反斜杠\\、换行\n制表\t、控制\u0001、DEL\u007f、行分隔\u2028、emoji😀、</script>",
    options: [], answer: "$\\frac{1}{2}$", analysis: "多行\r\n解析", tags: ["Algebra", "a", "三角", "函数"],
    assets: ["documents/x/xobjects/abc.png", "0b9c7a52-0000-4000-8000-000000000001"] },
  { id: "q4", type: "multiple", stem: "全角ＡＢＣ与半角abc", options: [{ key: "A", content: "１" }, { key: "B", content: "①" }],
    answer: "AB", analysis: "见【解析】", tags: ["数与式"], assets: [] },
];

const stems = ["（1）已知：x＝２，求 Y。", "如图，△ABC 中，∠A＝90°！", "Hello, World! 【注意】",
  "ＡＢＣ　ｄｅｆ", "‘单引号’“双引号”", "  多  空  白  ", "ΣΑΣ İstanbul", "①②③ ㎡ ℃"];

// 4 个题图：① 旧测试 tests/question-diagrams.test.mjs 的 valid（polygon + 两个 point + 带箭头 line）；
// ② coordinate：axes（grid: true）+ dashed polyline + arrowEnd；③ circle（非整数半径 123.4567）+
// text（<b>&文字"'，验证转义）；④ 坐标带 3 位以上小数（[333.3333, 0.0004]，验证 JS Math.round 语义）。
const diagrams = [
  { id: "polygon_point_line_arrow", diagram: {
    version: 1,
    kind: "geometry",
    altText: "三角形 ABC，其中 AB 有箭头",
    elements: [
      { type: "polygon", points: [[160, 760], [500, 160], [840, 760]], label: "△ABC" },
      { type: "point", at: [160, 760], label: "A" },
      { type: "point", at: [500, 160], label: "B" },
      { type: "line", from: [160, 760], to: [500, 160], label: "", arrowEnd: true },
    ],
  } },
  { id: "axes_grid_dashed_polyline", diagram: {
    version: 1,
    kind: "coordinate",
    altText: "坐标系与折线",
    elements: [
      { type: "axes", origin: [400, 500], xLabel: "x", yLabel: "y", grid: true },
      { type: "polyline", points: [[100, 900], [300, 500], [600, 700], [900, 200]], label: "折线", dashed: true, arrowEnd: true },
    ],
  } },
  { id: "circle_nonint_radius_text_escape", diagram: {
    version: 1,
    kind: "geometry",
    altText: "圆与文字标注",
    elements: [
      { type: "circle", center: [500, 500], radius: 123.4567, label: "⊙O" },
      { type: "text", at: [200, 200], text: "<b>&文字\"'" },
    ],
  } },
  { id: "high_precision_coordinates", diagram: {
    version: 1,
    kind: "coordinate",
    altText: "高精度坐标点",
    elements: [
      { type: "point", at: [333.3333, 0.0004], label: "P" },
    ],
  } },
];

const output = {
  hashes: payloads.map((payload) => ({ payload, expected: hash(payload) })),
  stems: stems.map((input) => ({ input, expected: comparableStem(input) })),
  svgs: diagrams.map(({ id, diagram }) => ({ id, diagram, svg: renderQuestionDiagramSvg(parseQuestionDiagram(diagram)) })),
};

const here = dirname(fileURLToPath(import.meta.url));
const outPath = join(here, "variation_golden.json");
writeFileSync(outPath, JSON.stringify(output, null, 2) + "\n", "utf8");
console.log(`wrote ${outPath}`);
