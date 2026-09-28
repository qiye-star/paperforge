/*
 * 09c §11.1：在页面里执行的界面检查。由 run.mjs 注入（Runtime.evaluate），也可以在浏览器控制台里粘贴后
 * `await __uiAudit.run({ allow: [...] })`。只读 DOM 与计算样式，不改页面。
 *
 * 这份文件只在浏览器页面上下文里跑（DevTools `Runtime.evaluate` 注入的整段源码字符串），不是 Node 模块，
 * 没有 import/export；下面这行只是告诉 eslint 这些标识符是浏览器全局，不是要在这里配 `eslint.config.mjs`
 * 的 env（那是 T15 的文件）。
 */
/* global document, window, location, getComputedStyle, innerWidth, innerHeight, Element, NodeFilter */
(() => {
  const AI_PATTERN = /(^|[^A-Za-z])AI([^A-Za-z]|$)/;
  const INTERACTIVE = "a[href],button,input,select,textarea,[role=button],[role=option],[role=tab],[role=menuitem],[role=checkbox]";

  function visible(element) {
    if (!(element instanceof Element)) return false;
    if (element.closest("[hidden],[aria-hidden='true'],.sr-only")) return false;
    const style = getComputedStyle(element);
    if (style.display === "none" || style.visibility === "hidden" || Number(style.opacity) === 0) return false;
    const rect = element.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0 && rect.bottom > 0 && rect.right > 0 && rect.top < innerHeight && rect.left < innerWidth;
  }

  function describe(element) {
    const parts = [];
    let node = element;
    for (let depth = 0; node && node.nodeType === 1 && depth < 4; depth += 1) {
      let part = node.tagName.toLowerCase();
      if (node.id) part += `#${node.id}`;
      else if (node.classList.length) part += `.${[...node.classList].slice(0, 2).join(".")}`;
      parts.unshift(part);
      node = node.parentElement;
    }
    return parts.join(" > ");
  }

  function textElements() {
    const out = new Set();
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    while (walker.nextNode()) {
      const text = walker.currentNode.textContent.trim();
      const parent = walker.currentNode.parentElement;
      if (text && parent && visible(parent)) out.add(parent);
    }
    return [...out];
  }

  function parseColor(value) {
    const match = value.match(/rgba?\(([^)]+)\)/);
    if (!match) return null;
    const [r, g, b, a = "1"] = match[1].split(/[,\s/]+/).filter(Boolean);
    return { r: Number(r), g: Number(g), b: Number(b), a: Number(a) };
  }

  function blend(top, bottom) {
    const a = top.a + bottom.a * (1 - top.a);
    if (a === 0) return { r: 0, g: 0, b: 0, a: 0 };
    const mix = (x, y) => (x * top.a + y * bottom.a * (1 - top.a)) / a;
    return { r: mix(top.r, bottom.r), g: mix(top.g, bottom.g), b: mix(top.b, bottom.b), a };
  }

  function luminance({ r, g, b }) {
    const channel = (v) => { const c = v / 255; return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4; };
    return 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b);
  }

  function contrast(a, b) {
    const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
    return (hi + 0.05) / (lo + 0.05);
  }

  function token(name) {
    const probe = document.createElement("i");
    probe.style.color = `var(${name})`;
    document.body.appendChild(probe);
    const value = getComputedStyle(probe).color;
    probe.remove();
    return parseColor(value);
  }

  /** 元素实际背后的底色；遇到半透明（磨砂）就在几种可能的底上各算一次，返回全部候选（取最不利的）。 */
  function backdrops(element) {
    const layers = [];
    for (let node = element; node && node.nodeType === 1; node = node.parentElement) {
      const color = parseColor(getComputedStyle(node).backgroundColor);
      if (color && color.a > 0) {
        layers.push(color);
        if (color.a >= 1) break;
      }
    }
    const base = [token("--bg"), token("--surface"), token("--orb-1") && blend({ ...token("--orb-1"), a: 0.36 }, token("--bg"))].filter(Boolean);
    const opaqueEnd = layers.length > 0 && layers[layers.length - 1].a >= 1;
    const candidates = opaqueEnd ? [layers.pop()] : base;
    return candidates.map((bottom) => layers.reduceRight((acc, layer) => blend(layer, acc), bottom));
  }

  function checkOverflow() {
    const findings = [];
    const root = document.scrollingElement;
    if (root.scrollWidth > innerWidth + 1) findings.push({ selector: "html", detail: `页面宽 ${root.scrollWidth} > 视口 ${innerWidth}` });
    const main = document.querySelector(".app-main");
    if (main && main.scrollWidth > main.clientWidth + 1) findings.push({ selector: ".app-main", detail: `主区宽 ${main.scrollWidth} > ${main.clientWidth}` });
    return findings;
  }

  function checkClipped() {
    const findings = [];
    for (const element of textElements()) {
      const style = getComputedStyle(element);
      if (!/(hidden|clip)/.test(style.overflow + style.overflowX)) continue;
      if (element.scrollWidth <= element.clientWidth + 1 && element.scrollHeight <= element.clientHeight + 1) continue;
      const ellipsis = style.textOverflow === "ellipsis" || style.webkitLineClamp !== "none";
      const titled = element.closest("[title]");
      if (!ellipsis || !titled) findings.push({ selector: describe(element), detail: `文字被裁：${element.textContent.trim().slice(0, 30)}` });
    }
    return findings;
  }

  function checkOverlap() {
    const findings = [];
    const items = [...document.querySelectorAll(INTERACTIVE)].filter(visible).slice(0, 400);
    for (const element of items) {
      const rect = element.getBoundingClientRect();
      const x = rect.left + rect.width / 2;
      const y = rect.top + rect.height / 2;
      const hit = document.elementFromPoint(x, y);
      if (!hit || element.contains(hit) || hit.contains(element)) continue;
      const hitInteractive = hit.closest(INTERACTIVE);
      if (hitInteractive && hitInteractive !== element && !hitInteractive.contains(element) && !element.contains(hitInteractive)) {
        findings.push({ selector: describe(element), detail: `中心点被 ${describe(hitInteractive)} 盖住` });
      }
    }
    return findings;
  }

  function checkType() {
    const size = [];
    const weight = [];
    for (const element of textElements()) {
      const style = getComputedStyle(element);
      if (parseFloat(style.fontSize) < 12) size.push({ selector: describe(element), detail: `${style.fontSize}` });
      if (Number(style.fontWeight) > 600) weight.push({ selector: describe(element), detail: `${style.fontWeight}` });
    }
    return { size, weight };
  }

  function checkAiText() {
    const findings = [];
    for (const element of textElements()) {
      const own = [...element.childNodes].filter((node) => node.nodeType === 3).map((node) => node.textContent).join("");
      if (AI_PATTERN.test(own)) findings.push({ selector: describe(element), detail: own.trim().slice(0, 40) });
    }
    for (const element of document.querySelectorAll("[aria-label],[title]")) {
      for (const attribute of ["aria-label", "title"]) {
        const value = element.getAttribute(attribute);
        if (value && AI_PATTERN.test(value)) findings.push({ selector: describe(element), detail: `${attribute}="${value}"` });
      }
    }
    return findings;
  }

  function checkAttention(allow) {
    const reds = ["--attention", "--attention-text", "--attention-soft", "--attention-line"].map(token).filter(Boolean).map((c) => `${Math.round(c.r)},${Math.round(c.g)},${Math.round(c.b)}`);
    const key = (value) => { const c = parseColor(value); return c && c.a > 0 ? `${Math.round(c.r)},${Math.round(c.g)},${Math.round(c.b)}` : null; };
    const findings = [];
    for (const element of document.body.querySelectorAll("*")) {
      if (!visible(element)) continue;
      const style = getComputedStyle(element);
      const used = [style.color, style.backgroundColor, style.borderTopColor, style.fill, style.stroke].map(key);
      if (!used.some((value) => value && reds.includes(value))) continue;
      if (allow.some((selector) => element.closest(selector))) continue;
      findings.push({ selector: describe(element), detail: element.textContent.trim().slice(0, 30) || "（无文字）" });
    }
    return findings;
  }

  function checkContrast() {
    const findings = [];
    for (const element of textElements()) {
      if (element.closest("[disabled],[aria-disabled='true'],input::placeholder")) continue;
      const fg = parseColor(getComputedStyle(element).color);
      if (!fg) continue;
      const worst = Math.min(...backdrops(element).map((bg) => contrast(blend(fg, bg), bg)));
      if (worst < 4.5) findings.push({ selector: describe(element), detail: `对比度 ${worst.toFixed(2)}：${element.textContent.trim().slice(0, 20)}` });
    }
    return findings;
  }

  function checkNative() {
    const selects = [...document.querySelectorAll("select")].map((element) => ({ selector: describe(element), detail: "原生 <select>" }));
    const calls = (window.__uiAuditDialogCalls ?? []).map((call) => ({ selector: "window", detail: call }));
    return { selects, calls };
  }

  function checkMotion() {
    const transformAnimations = document.getAnimations().filter((animation) => {
      const keyframes = animation.effect?.getKeyframes?.() ?? [];
      return animation.playState === "running" && keyframes.some((frame) => "transform" in frame || "translate" in frame || "scale" in frame);
    });
    return transformAnimations.map((animation) => ({ selector: describe(animation.effect?.target ?? document.body), detail: "减少动态效果下仍有 transform 动画" }));
  }

  function checkTransparency() {
    return [...document.querySelectorAll(".glass,.glass-bar,.glass-float")]
      .filter((element) => { const style = getComputedStyle(element); return (style.backdropFilter || style.webkitBackdropFilter || "none") !== "none"; })
      .map((element) => ({ selector: describe(element), detail: "减少透明度 / 关闭磨砂下仍有 backdrop-filter" }));
  }

  window.__uiAudit = {
    helpers: { parseColor, blend, contrast, luminance },
    async run({ allow = [], motion = false, transparency = false } = {}) {
      const type = checkType();
      const native = checkNative();
      return {
        url: location.pathname + location.search,
        viewport: `${innerWidth}x${innerHeight}`,
        theme: document.documentElement.dataset.theme ?? "light",
        checks: {
          overflow: checkOverflow(),
          clipped: checkClipped(),
          overlap: checkOverlap(),
          fontSize: type.size,
          fontWeight: type.weight,
          aiText: checkAiText(),
          attention: checkAttention(allow),
          contrast: checkContrast(),
          nativeSelect: native.selects,
          dialogCalls: native.calls,
          motion: motion ? checkMotion() : [],
          transparency: transparency ? checkTransparency() : [],
        },
      };
    },
  };
})();
