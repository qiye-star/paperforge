// 09c §十：测试只迁移、不删减。用法（在 frontend/ 下）：
//   node tools/test-count.mjs <out.json>                 统计各包每个测试文件的用例数
//   node tools/test-count.mjs --compare <before> <after> 逐文件对比，打印变少与消失的文件
import { execSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const PACKAGES = ["@jianti/domain", "@jianti/api-client", "@jianti/ui", "@jianti/teacher"];
const root = process.cwd();

function count(pkg) {
  const out = path.join(os.tmpdir(), `test-count-${pkg.replace(/\W/g, "_")}.json`);
  try {
    execSync(`pnpm --filter ${pkg} exec vitest run --reporter=json --outputFile="${out}"`, { stdio: "ignore" });
  } catch {
    // 有失败用例时 vitest 退出码非 0，但 JSON 照样写出来；没有测试的包没有输出文件。
  }
  if (!fs.existsSync(out)) return {};
  const report = JSON.parse(fs.readFileSync(out, "utf8"));
  const files = {};
  for (const result of report.testResults ?? []) {
    const rel = path.relative(root, result.name).replaceAll("\\", "/");
    files[rel] = (result.assertionResults ?? []).length;
  }
  return files;
}

const args = process.argv.slice(2);
if (args[0] === "--compare") {
  const before = JSON.parse(fs.readFileSync(args[1], "utf8"));
  const after = JSON.parse(fs.readFileSync(args[2], "utf8"));
  const names = [...new Set([...Object.keys(before), ...Object.keys(after)])].sort();
  let totalBefore = 0;
  let totalAfter = 0;
  for (const name of names) {
    const b = before[name] ?? 0;
    const a = after[name] ?? 0;
    totalBefore += b;
    totalAfter += a;
    if (a !== b) console.log(`${a < b ? "↓" : "↑"} ${name}: ${b} → ${a}`);
  }
  console.log(`合计：${totalBefore} → ${totalAfter}`);
  process.exit(totalAfter < totalBefore ? 1 : 0);
} else {
  const target = args[0];
  if (!target) throw new Error("用法：node tools/test-count.mjs <out.json>");
  const all = {};
  for (const pkg of PACKAGES) Object.assign(all, count(pkg));
  fs.writeFileSync(target, `${JSON.stringify(all, null, 2)}\n`);
  console.log(`写入 ${target}：${Object.keys(all).length} 个文件，${Object.values(all).reduce((s, n) => s + n, 0)} 条用例`);
}
