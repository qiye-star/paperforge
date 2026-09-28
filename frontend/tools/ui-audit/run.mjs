// 09c §11.2：用本机 Chromium / Edge 的 DevTools 协议跑 audit.js。先手动登录，之后全程站内跳转，不刷新页面。
// 用法（在 frontend/ 下）：node tools/ui-audit/run.mjs --base http://localhost --out tools/ui-audit/out
// 也可以接管一个已经登录好的窗口：node tools/ui-audit/run.mjs --attach 9222 --base http://localhost --out tools/ui-audit/out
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
const ATTACH_PORT = args.attach ? Number(args.attach) : null;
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

async function findTab(port) {
  const tabs = await (await fetch(`http://127.0.0.1:${port}/json`)).json();
  return tabs.find((t) => t.type === "page" && t.url.startsWith(BASE));
}

async function launch() {
  const profile = path.join(here, ".profile");
  fs.mkdirSync(profile, { recursive: true });
  const port = 9300 + Math.floor(Math.random() * 400);
  spawn(browserPath(), [`--remote-debugging-port=${port}`, `--user-data-dir=${profile}`, "--no-first-run", "--window-size=1500,1000", BASE], { stdio: "ignore", detached: true }).unref();
  for (let attempt = 0; attempt < 50; attempt += 1) {
    try {
      const tab = await findTab(port);
      if (tab) return tab.webSocketDebuggerUrl;
    } catch { /* 还没起来 */ }
    await sleep(300);
  }
  throw new Error("浏览器没有起来");
}

/** --attach：接管一个已经在跑、教师已登录的 Chromium/Edge，取它 URL 以 --base 开头的那个标签页。不启动新浏览器。 */
async function attach(port) {
  const tab = await findTab(port);
  if (!tab) throw new Error(`端口 ${port} 上没有找到 URL 以 ${BASE} 开头的标签页——先在那个窗口打开 ${BASE}`);
  return tab.webSocketDebuggerUrl;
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

/**
 * 站内跳转到 href：先找当前页面上的 a[href=href]（整页刷新会退出登录，所以绝不用 location.href /
 * reload）。审核台（`review`）是脱离应用外壳的全屏路由，侧栏不在，下一步要跳的链接自然也不在——这时先点
 * 审核台自带的返回链接（标题「返回上传工作台」的 a[href="/"]）回到应用外壳，再轮询等目标链接出现（最多
 * ~3s，给外壳重新挂载留时间），找到后再点。仍然找不到才报错。
 */
const go = (href) => {
  const hrefJson = JSON.stringify(href);
  return `(async () => {
    const target = ${hrefJson};
    const findTarget = () => [...document.querySelectorAll('a[href]')].find((x) => x.getAttribute('href') === target);
    let a = findTarget();
    if (!a) {
      const back = [...document.querySelectorAll('a[href]')].find((x) => x.getAttribute('href') === '/');
      if (back) back.click();
      const start = Date.now();
      while (!a && Date.now() - start < 3000) {
        await new Promise((resolve) => setTimeout(resolve, 100));
        a = findTarget();
      }
    }
    if (!a) throw new Error('找不到链接 ' + target);
    a.click();
  })()`;
};
const click = (selector) => `(() => { const el = document.querySelector(${JSON.stringify(selector)}); if (!el) throw new Error('找不到 ${selector}'); el.click(); })()`;

const STATE_STEPS = {
  workbench: [go("/")],
  bank: [go("/bank")],
  "bank-edit": [go("/bank"), "wait:800", click(".question-card .edit-action"), "wait:600", click('.question-edit-sheet [aria-pressed]')],
  review: [go("/"), "wait:800", click("a.upload-task-review")],
  models: [go("/settings/models")],
  usage: [go("/settings/usage")],
};

/** 已登录 / 已经在应用里的判断：应用外壳挂了，或者当前就停在审核台这个脱离外壳的全屏路由上。 */
const LOGGED_IN_CHECK = `(() => {
  if (document.querySelector('.app-frame')) return true;
  if (location.pathname.includes('/review')) return true;
  const backLink = [...document.querySelectorAll('a[href="/"]')].find((a) => a.title === '返回上传工作台');
  return Boolean(backLink);
})()`;

async function runSteps(cdp, steps) {
  for (const step of steps) {
    if (step.startsWith("wait:")) await sleep(Number(step.slice(5)));
    else await evaluate(cdp, step);
  }
  await sleep(900);
}

/** 一个组合失败后的恢复：站内跳回工作台，为下一个组合让页面回到已知状态；失败不影响继续跑后面的组合。 */
async function recover(cdp) {
  try {
    await evaluate(cdp, go("/"));
    await sleep(600);
  } catch { /* 尽力而为，恢复不了也继续下一个组合 */ }
}

function writeReport(reports) {
  fs.writeFileSync(path.join(OUT, "report.json"), `${JSON.stringify(reports, null, 2)}\n`);
}

async function main() {
  fs.mkdirSync(OUT, { recursive: true });
  const wsUrl = ATTACH_PORT ? await attach(ATTACH_PORT) : await launch();
  const cdp = connect(wsUrl);
  await cdp.ready;
  await cdp.send("Runtime.enable");
  await cdp.send("Page.enable");
  if (!(await evaluate(cdp, LOGGED_IN_CHECK).catch(() => false))) {
    console.log("请在打开的浏览器窗口里登录；登录完成后脚本自动继续……");
    while (!(await evaluate(cdp, LOGGED_IN_CHECK).catch(() => false))) await sleep(1000);
  }
  // 原生弹窗换成会记账的桩（检查 6）：调用即记录，并返回「取消」，不卡住脚本。
  await evaluate(cdp, "window.__uiAuditDialogCalls = []; for (const name of ['alert','confirm','prompt']) window[name] = (msg) => { window.__uiAuditDialogCalls.push(name + ': ' + msg); return name === 'prompt' ? null : false; }; true");
  await evaluate(cdp, AUDIT);

  const reports = [];
  for (const state of STATES) {
    for (const [width, height] of SIZES) {
      for (const theme of THEMES) {
        try {
          await cdp.send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: false });
          await cdp.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: theme }] });
          await evaluate(cdp, `(() => { try { localStorage.setItem('jianti.theme', 'system'); } catch {} document.documentElement.dataset.theme = ${JSON.stringify(theme)}; })()`);
          await runSteps(cdp, STATE_STEPS[state]);
          const report = await evaluate(cdp, `__uiAudit.run({ allow: ${JSON.stringify(ALLOW)} })`);
          report.state = state;
          reports.push(report);
          const shot = await cdp.send("Page.captureScreenshot", { format: "png" });
          fs.writeFileSync(path.join(OUT, `${state}-${width}x${height}-${theme}.png`), Buffer.from(shot.data, "base64"));
        } catch (error) {
          reports.push({ state, viewport: `${width}x${height}`, theme, error: error.message ?? String(error) });
          await recover(cdp);
        }
        writeReport(reports);
      }
    }
  }
  // 检查 7：减少动态效果 / 减少透明度（1440×900、浅色，每个状态一次）
  await cdp.send("Emulation.setDeviceMetricsOverride", { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
  await cdp.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-motion", value: "reduce" }, { name: "prefers-reduced-transparency", value: "reduce" }] });
  for (const state of STATES) {
    try {
      await runSteps(cdp, STATE_STEPS[state]);
      await sleep(1000);
      const report = await evaluate(cdp, `__uiAudit.run({ allow: ${JSON.stringify(ALLOW)}, motion: true, transparency: true })`);
      report.state = `${state} · 减少动态效果与透明度`;
      reports.push(report);
    } catch (error) {
      reports.push({ state: `${state} · 减少动态效果与透明度`, viewport: "1440x900", theme: "light", error: error.message ?? String(error) });
      await recover(cdp);
    }
    writeReport(reports);
  }
  const total = reports.reduce((sum, report) => sum + (report.checks ? Object.values(report.checks).reduce((n, list) => n + list.length, 0) : 1), 0);
  for (const report of reports) {
    if (report.error) {
      console.log(`✗ ${report.state} ${report.viewport} ${report.theme}: 脚本出错——${report.error}`);
      continue;
    }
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
