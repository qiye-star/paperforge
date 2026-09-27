// 用法（仓库根）：node backend/tests/unit/golden/make_variation_golden.mjs
// 直接把 JSON 写到 backend/tests/unit/golden/variation_golden.json（UTF-8，无 BOM）——
// 不用 shell 重定向（`node ... > file`），Windows 控制台/PowerShell 默认编码会把中文
// payload 写成乱码或非 UTF-8，改成脚本内部 fs.writeFileSync(..., "utf8") 规避（见
// task-2-brief.md 与 implementer-common.md 的告诫）。
//
// 哈希：照抄 lib/variation-workflow.ts:variationSourceContentHash（该文件 import "server-only"，不能直接 import）。
// 归一化：照抄 lib/question-variations.ts:comparableStem（未导出）。两处都是一行，逐字复制，不改写。
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { writeFileSync } from "node:fs";

const hash = (p) => createHash("sha256").update(JSON.stringify(p)).digest("hex");
const comparableStem = (value) => value.normalize("NFKC").toLocaleLowerCase("zh-CN")
  .replace(/[\s，。！？；：、,.!?;:'"“”‘’（）()【】\[\]]+/g, "");

const payloads = [
  { id: "q1", type: "single", stem: "已知 $x^2=4$，求 $x$", options: [{ key: "A", content: "2" }, { key: "B", content: "-2" }],
    answer: "A", analysis: "开方得 $x=\\pm 2$。", tags: ["一元二次方程", "开方"], assets: [] },
  { id: "5d6f1c1e-8a4b-4c3e-9f0a-1b2c3d4e5f60", type: "fill", stem: "填空：___", options: [], answer: "3", analysis: "",
    tags: [], assets: ["documents/5d6f1c1e-8a4b-4c3e-9f0a-1b2c3d4e5f60/crops/q/a.jpg"] },
  { id: "q3", type: "answer", stem: "引号\"与反斜杠\\、换行\n制表\t、控制\u0001、DEL\u007f、行分隔 、emoji😀、</script>",
    options: [], answer: "$\\frac{1}{2}$", analysis: "多行\r\n解析", tags: ["Algebra", "a", "三角", "函数"],
    assets: ["documents/x/xobjects/abc.png", "0b9c7a52-0000-4000-8000-000000000001"] },
  { id: "q4", type: "multiple", stem: "全角ＡＢＣ与半角abc", options: [{ key: "A", content: "１" }, { key: "B", content: "①" }],
    answer: "AB", analysis: "见【解析】", tags: ["数与式"], assets: [] },
];

const stems = ["（1）已知：x＝２，求 Y。", "如图，△ABC 中，∠A＝90°！", "Hello, World! 【注意】",
  "ＡＢＣ　ｄｅｆ", "‘单引号’“双引号”", "  多  空  白  ", "ΣΑΣ İstanbul", "①②③ ㎡ ℃"];

const output = {
  hashes: payloads.map((payload) => ({ payload, expected: hash(payload) })),
  stems: stems.map((input) => ({ input, expected: comparableStem(input) })),
};

const here = dirname(fileURLToPath(import.meta.url));
const outPath = join(here, "variation_golden.json");
writeFileSync(outPath, JSON.stringify(output, null, 2) + "\n", "utf8");
console.log(`wrote ${outPath}`);
