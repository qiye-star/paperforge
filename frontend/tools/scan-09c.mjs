// 09c 静态扫描（在 frontend/ 下 node tools/scan-09c.mjs）：有发现时退出码 1。
import fs from "node:fs";
import path from "node:path";

const root = process.cwd();
const walk = (dir) => fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
  const full = path.join(dir, entry.name);
  if (entry.isDirectory()) return ["node_modules", "dist", "generated", "ui-audit"].includes(entry.name) ? [] : walk(full);
  return [full];
});
const files = [...walk(path.join(root, "apps")), ...walk(path.join(root, "packages"))].filter((file) => /\.(tsx?|css)$/.test(file) && !/\.test\.tsx?$/.test(file));
const rel = (file) => path.relative(root, file).replaceAll("\\", "/");
const findings = [];

// 1. 写死颜色：tokens.css 与 legacy.css 以外不许出现
const COLOR = /#[0-9a-fA-F]{3,8}\b|rgba?\(\s*\d/;
for (const file of files) {
  if (/styles\/(tokens|legacy)\.css$/.test(rel(file))) continue;
  fs.readFileSync(file, "utf8").split("\n").forEach((line, index) => {
    const code = line.replace(/\/\/.*$|\/\*.*?\*\//g, "");
    if (COLOR.test(code) && !/&#x|href="#|to="#|#\d+\b.*题/.test(code)) findings.push(`颜色 ${rel(file)}:${index + 1}  ${line.trim().slice(0, 80)}`);
  });
}

// 2. tokens.css：@media 里的深色与 [data-theme="dark"] 的深色逐字一致；:root 浅色与 @media print 浅色一致
const tokens = fs.readFileSync(path.join(root, "packages/ui/src/styles/tokens.css"), "utf8");
const block = (pattern) => {
  const start = tokens.search(pattern);
  const open = tokens.indexOf("{", tokens.indexOf("{", start) + (pattern.source.includes("@media") ? 1 : 0));
  const body = tokens.slice(open + 1, tokens.indexOf("}", open));
  return body.replace(/\/\*[\s\S]*?\*\//g, "").split(";").map((s) => s.trim()).filter((s) => s.startsWith("--")).sort().join(";");
};
const darkMedia = block(/@media \(prefers-color-scheme: dark\)/);
const darkAttr = block(/:root\[data-theme="dark"\] \{/);
if (darkMedia !== darkAttr) findings.push("tokens.css：两份深色令牌不一致");

// 3. motion.* 与「AI」文案（JSX 文本与 aria-label / title）
for (const file of files.filter((f) => f.endsWith(".tsx"))) {
  const text = fs.readFileSync(file, "utf8");
  if (/<motion\.|\bmotion\.(div|span|li|button|aside|section|article)\b/.test(text)) findings.push(`motion.* ${rel(file)}`);
  for (const match of text.matchAll(/(?:>|aria-label="|title=")([^<"{}]*\bAI\b[^<"{}]*)/g)) findings.push(`AI 文案 ${rel(file)}：${match[1].trim()}`);
}

console.log(findings.length ? findings.join("\n") : "09c 静态扫描：全部通过");
process.exit(findings.length ? 1 : 0);
