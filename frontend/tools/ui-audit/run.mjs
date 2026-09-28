// 09c §11.2：用本机 Chromium / Edge 的 DevTools 协议跑 audit.js。先手动登录，之后全程站内跳转，不刷新页面。
// 用法（在 frontend/ 下）：node tools/ui-audit/run.mjs --base http://localhost --out tools/ui-audit/out
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

const here = path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1"));
const args = Object.fromEntries(process.argv.slice(2).reduce((pairs, arg, index, all) => {
  if (arg.startsWith("--")) pairs.push([arg.slice(2), all[index + 1]?.startsWith("--") || all[index + 1] === undefined ? "1" : all[index + 1]]);
  return pairs;
}, []));
const BASE = args.base ?? "http://localhost";
const OUT = path.resolve(args.out ?? path.join(here, "out"));
const SIZES = (args.sizes ?? "1280x800,1366x768,1440x900,1920x1080").split(",").map((s) => s.split("x").map(Number));
const THEMES = (args.themes ?? "light,dark").split(",");
const STATES = (args.states ?? "workbench,bank,bank-edit,review,models,usage").split(",");
const ALLOW = JSON.parse(fs.readFileSync(path.join(here, "attention-allow.json"), "utf8"));
const AUDIT = fs.readFileSync(path.join(here, "audit.js"), "utf8");

function browserPath() {
  if (process.env.CHROMIUM_EXECUTABLE_PATH) return process.env.CHROMIUM_EXECUTABLE_PATH;
  const candidates = [
    "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
    "C:/Program Files/Microsoft/Edge/Application/msedge.exe",
    "C:/Program Files/Google/Chrome/Application/chrome.exe",
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/usr/bin/chromium",
  ];
  const hit = candidates.find((candidate) => fs.existsSync(candidate));
  if (!hit) throw new Error("找不到浏览器：设置 CHROMIUM_EXECUTABLE_PATH");
  return hit;
}

async function launch() {
  const profile = path.join(here, ".profile");
  fs.mkdirSync(profile, { recursive: true });
  const port = 9300 + Math.floor(Math.random() * 400);
  spawn(browserPath(), [`--remote-debugging-port=${port}`, `--user-data-dir=${profile}`, "--no-first-run", "--window-size=1500,1000", BASE], { stdio: "ignore", detached: true }).unref();
  for (let attempt = 0; attempt < 50; attempt += 1) {
    try {
      const tabs = await (await fetch(`http://127.0.0.1:${port}/json`)).json();
      const tab = tabs.find((t) => t.type === "page" && t.url.startsWith(BASE));
      if (tab) return tab.webSocketDebuggerUrl;
    } catch { /* 还没起来 */ }
    await sleep(300);
  }
  throw new Error("浏览器没有起来");
}

function connect(url) {
  const socket = new WebSocket(url);
  let nextId = 1;
  const pending = new Map();
  socket.addEventListener("message", (event) => {
    const message = JSON.parse(event.data);
    if (message.id && pending.has(message.id)) {
      const { resolve, reject } = pending.get(message.id);
      pending.delete(message.id);
      if (message.error) reject(new Error(message.error.message));
      else resolve(message.result);
    }
  });
  const ready = new Promise((resolve) => socket.addEventListener("open", resolve));
  return {
    ready,
    send(method, params = {}) {
      const id = nextId++;
      socket.send(JSON.stringify({ id, method, params }));
      return new Promise((resolve, reject) => pending.set(id, { resolve, reject }));
    },
    close: () => socket.close(),
  };
}

async function evaluate(cdp, expression) {
  const result = await cdp.send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
  if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description ?? "页面脚本出错");
  return result.result.value;
}

/** 站内跳转：点导航里的 a[href]（整页刷新会退出登录）。 */
const go = (href) => `(() => { const a = [...document.querySelectorAll('a[href]')].find((x) => x.getAttribute('href') === ${JSON.stringify(href)}); if (!a) throw new Error('找不到链接 ${href}'); a.click(); })()`;
const click = (selector) => `(() => { const el = document.querySelector(${JSON.stringify(selector)}); if (!el) throw new Error('找不到 ${selector}'); el.click(); })()`;

const STATE_STEPS = {
  workbench: [go("/")],
  bank: [go("/bank")],
  "bank-edit": [go("/bank"), "wait:800", click(".question-card .edit-action"), "wait:600", click('.question-edit-sheet [aria-pressed]')],
  review: [go("/"), "wait:800", click("a.upload-task-review")],
  models: [go("/settings/models")],
  usage: [go("/settings/usage")],
};

async function runSteps(cdp, steps) {
  for (const step of steps) {
    if (step.startsWith("wait:")) await sleep(Number(step.slice(5)));
    else await evaluate(cdp, step);
  }
  await sleep(900);
}

async function main() {
  fs.mkdirSync(OUT, { recursive: true });
  const cdp = connect(await launch());
  await cdp.ready;
  await cdp.send("Runtime.enable");
  await cdp.send("Page.enable");
  console.log("请在打开的浏览器窗口里登录；登录完成后脚本自动继续……");
  while (!(await evaluate(cdp, "Boolean(document.querySelector('.app-frame'))").catch(() => false))) await sleep(1000);
  // 原生弹窗换成会记账的桩（检查 6）：调用即记录，并返回「取消」，不卡住脚本。
  await evaluate(cdp, "window.__uiAuditDialogCalls = []; for (const name of ['alert','confirm','prompt']) window[name] = (msg) => { window.__uiAuditDialogCalls.push(name + ': ' + msg); return name === 'prompt' ? null : false; }; true");
  await evaluate(cdp, AUDIT);

  const reports = [];
  for (const state of STATES) {
    for (const [width, height] of SIZES) {
      for (const theme of THEMES) {
        await cdp.send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: false });
        await cdp.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: theme }] });
        await evaluate(cdp, `(() => { try { localStorage.setItem('jianti.theme', 'system'); } catch {} document.documentElement.dataset.theme = ${JSON.stringify(theme)}; })()`);
        await runSteps(cdp, STATE_STEPS[state]);
        const report = await evaluate(cdp, `__uiAudit.run({ allow: ${JSON.stringify(ALLOW)} })`);
        report.state = state;
        reports.push(report);
        const shot = await cdp.send("Page.captureScreenshot", { format: "png" });
        fs.writeFileSync(path.join(OUT, `${state}-${width}x${height}-${theme}.png`), Buffer.from(shot.data, "base64"));
      }
    }
  }
  // 检查 7：减少动态效果 / 减少透明度（1440×900、浅色，每个状态一次）
  await cdp.send("Emulation.setDeviceMetricsOverride", { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
  await cdp.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-motion", value: "reduce" }, { name: "prefers-reduced-transparency", value: "reduce" }] });
  for (const state of STATES) {
    await runSteps(cdp, STATE_STEPS[state]);
    await sleep(1000);
    const report = await evaluate(cdp, `__uiAudit.run({ allow: ${JSON.stringify(ALLOW)}, motion: true, transparency: true })`);
    report.state = `${state} · 减少动态效果与透明度`;
    reports.push(report);
  }
  fs.writeFileSync(path.join(OUT, "report.json"), `${JSON.stringify(reports, null, 2)}\n`);
  const total = reports.reduce((sum, report) => sum + Object.values(report.checks).reduce((n, list) => n + list.length, 0), 0);
  for (const report of reports) {
    const bad = Object.entries(report.checks).filter(([, list]) => list.length);
    if (bad.length) console.log(`✗ ${report.state} ${report.viewport} ${report.theme}: ${bad.map(([name, list]) => `${name}×${list.length}`).join(" ")}`);
  }
  console.log(total === 0 ? `全部通过（${reports.length} 个组合）` : `共 ${total} 条发现，详见 ${path.join(OUT, "report.json")}`);
  cdp.close();
  process.exit(total === 0 ? 0 : 1);
}

main().catch((error) => {
  console.error(error);
  process.exit(2);
});
