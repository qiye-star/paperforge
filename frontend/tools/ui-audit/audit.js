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
  /** 盖在页面上的模态层：对话框、面板（Sheet 的 role=dialog）、它们的遮罩。 */
  const MODAL_LAYER = "[aria-modal='true'],[role=dialog],[role=alertdialog],.ui-scrim,.ui-sheet-scrim";
  const INTERACTIVE = "a[href],button,input,select,textarea,[role=button],[role=option],[role=tab],[role=menuitem],[role=checkbox]";

  function visible(element) {
    if (!(element instanceof Element)) return false;
    if (element.closest("[hidden],[aria-hidden='true'],[inert],.sr-only")) return false;
    const style = getComputedStyle(element);
    if (style.display === "none" || style.visibility === "hidden" || Number(style.opacity) === 0) return false;
    // 关着的 <details> 里的内容：Chrome 用 content-visibility 把它藏起来，getBoundingClientRect 却照样给出
    // 布局尺寸（审核台「更多」菜单里的按钮因此被当成「盖在编辑区上」）。checkVisibility 能识别这种情况。
    if (typeof element.checkVisibility === "function" && !element.checkVisibility({ contentVisibilityAuto: true, opacityProperty: true, visibilityProperty: true })) return false;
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

  /*
   * 计算样式里的颜色 → { r, g, b, a }（sRGB 0~255）。Chrome 对 color-mix()、相对颜色等返回的不只是
   * rgb()/rgba()：`color-mix(in srgb, …)` 得到 `color(srgb r g b / a)`（0~1 小数），`in oklab` 得到
   * `oklab(…)`，还有 oklch / srgb-linear / display-p3。旧实现只认 rgb()，其余一律返回 null，调用方
   * 就把那一层底色当成透明跳过——审核台 `.question-box-section`（`color-mix(in srgb, var(--surface) 92%,
   * transparent)`）因此被算成 1.00:1 的假阳性。认不出的格式返回 null，由调用方报「无法解析」，不再静默跳过。
   */
  const clamp255 = (v) => Math.min(255, Math.max(0, v * 255));
  const toSrgbGamma = (c) => (c <= 0.0031308 ? 12.92 * c : 1.055 * c ** (1 / 2.4) - 0.055);
  const fromSrgbGamma = (c) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
  function linearToColor(lr, lg, lb, a) {
    return { r: clamp255(toSrgbGamma(lr)), g: clamp255(toSrgbGamma(lg)), b: clamp255(toSrgbGamma(lb)), a };
  }
  function oklabToColor(L, A, B, a) {
    const l = (L + 0.3963377774 * A + 0.2158037573 * B) ** 3;
    const m = (L - 0.1055613458 * A - 0.0638541728 * B) ** 3;
    const s = (L - 0.0894841775 * A - 1.2914855480 * B) ** 3;
    return linearToColor(
      4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
      -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
      -0.0041960863 * l - 0.7034186147 * m + 1.7076147010 * s,
      a,
    );
  }
  /** 一个分量：`none` → 0；百分数按 scale 换算；其余按数字。 */
  function component(token, scale = 1) {
    if (token === undefined || token === "none") return 0;
    if (token.endsWith("%")) return (Number(token.slice(0, -1)) / 100) * scale;
    if (token.endsWith("deg")) return Number(token.slice(0, -3));
    return Number(token);
  }
  function parseColor(value) {
    if (typeof value !== "string") return null;
    const text = value.trim().toLowerCase();
    if (text === "transparent") return { r: 0, g: 0, b: 0, a: 0 };
    const match = text.match(/^([a-z-]+)\((.*)\)$/);
    if (!match) return null;
    const [, fn, body] = match;
    const [channels, alphaPart] = body.split("/");
    const parts = channels.split(/[\s,]+/).filter(Boolean);
    let alpha = alphaPart !== undefined ? component(alphaPart.trim(), 1) : undefined;
    let color = null;
    if (fn === "rgb" || fn === "rgba") {
      if (alpha === undefined && parts.length === 4) alpha = component(parts[3], 1);
      color = { r: component(parts[0], 255), g: component(parts[1], 255), b: component(parts[2], 255) };
    } else if (fn === "color") {
      const [space, ...rest] = parts;
      const [x, y, z] = rest.map((part) => component(part, 1));
      if (space === "srgb") color = { r: clamp255(x), g: clamp255(y), b: clamp255(z) };
      else if (space === "srgb-linear") color = linearToColor(x, y, z);
      else if (space === "display-p3") {
        const [lx, ly, lz] = [x, y, z].map(fromSrgbGamma);
        color = linearToColor(
          1.2249401 * lx - 0.2249404 * ly,
          -0.0420569 * lx + 1.0420571 * ly,
          -0.0196376 * lx - 0.0786361 * ly + 1.0982735 * lz,
        );
      }
    } else if (fn === "oklab") {
      color = oklabToColor(component(parts[0], 1), component(parts[1], 0.4), component(parts[2], 0.4));
    } else if (fn === "oklch") {
      const [L, C, H] = [component(parts[0], 1), component(parts[1], 0.4), component(parts[2], 1)];
      const rad = (H * Math.PI) / 180;
      color = oklabToColor(L, C * Math.cos(rad), C * Math.sin(rad));
    }
    if (!color || [color.r, color.g, color.b].some((v) => !Number.isFinite(v))) return null;
    return { r: color.r, g: color.g, b: color.b, a: alpha === undefined || !Number.isFinite(alpha) ? 1 : Math.min(1, Math.max(0, alpha)) };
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

  /**
   * 纯函数，便于单测。layers：从元素往外、直到第一层不透明底色为止的各层底色（a > 0），磨砂层带
   * `glass: true`；bases：「最不利的底」候选（页面底色、卡片底色、光斑叠在页面底色上）。
   * - 一路都是半透明：不知道下面是什么，在每个候选上各叠一次。
   * - 碰到不透明底色、中间没有磨砂层：只有这一种底。
   * - 中间有磨砂层（backdrop-filter）：磨砂背后透出来的是滚过去的内容与光斑，不是 DOM 祖先的底色——
   *   规格 11.1 第 5 条「磨砂区按最不利的底算」，所以祖先底色之外再加上全部候选。
   */
  function compositeBackdrops(layers, bases) {
    const opaqueIndex = layers.findIndex((layer) => layer.a >= 1);
    const translucent = opaqueIndex >= 0 ? layers.slice(0, opaqueIndex) : layers;
    const glassy = translucent.some((layer) => layer.glass);
    const bottoms = opaqueIndex < 0 ? bases : glassy ? [layers[opaqueIndex], ...bases] : [layers[opaqueIndex]];
    return bottoms.map((bottom) => translucent.reduceRight((acc, layer) => blend(layer, acc), bottom));
  }

  /** 候选底：--bg、--surface，以及页面上实际显示着的每个光斑（它自己的颜色与不透明度）叠在 --bg 上。 */
  function baseBackdrops() {
    const bg = token("--bg");
    const bases = [bg, token("--surface")].filter(Boolean);
    if (!bg) return bases;
    for (const orb of document.querySelectorAll(".ambient .orb")) {
      if (!visible(orb)) continue;
      const color = parseColor(getComputedStyle(orb).backgroundColor);
      const alpha = Number(getComputedStyle(orb).opacity);
      if (color && color.a > 0 && alpha > 0) bases.push(blend({ ...color, a: color.a * alpha }, bg));
    }
    return bases;
  }

  /** 元素实际背后的底色候选（取最不利的）；某层底色认不出格式时返回 { unparsed }，由调用方报出来。 */
  function backdrops(element, bases) {
    const layers = [];
    for (let node = element; node && node.nodeType === 1; node = node.parentElement) {
      const style = getComputedStyle(node);
      const color = parseColor(style.backgroundColor);
      if (!color) return { unparsed: `${describe(node)} 的底色 ${style.backgroundColor}` };
      if (color.a > 0) {
        const glass = (style.backdropFilter || style.webkitBackdropFilter || "none") !== "none";
        layers.push({ ...color, glass });
        if (color.a >= 1) break;
      }
    }
    return { list: compositeBackdrops(layers, bases) };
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

  /**
   * element 的中心点命中的是 hit；返回盖住它的另一个可点元素，没有就返回 null。
   * 被打开着的模态层（对话框 / 面板 / 它们的遮罩）盖住的页面内容是设计如此，不是「控件互相盖住」：
   * 模态打开时背后的页面本来就点不到，只有同一层里的控件互相压住才算。
   */
  function coveringControl(element, hit) {
    if (!hit || element.contains(hit) || hit.contains(element)) return null;
    const layer = hit.closest(MODAL_LAYER);
    if (layer && !layer.contains(element)) return null;
    const hitInteractive = hit.closest(INTERACTIVE);
    if (hitInteractive && hitInteractive !== element && !hitInteractive.contains(element) && !element.contains(hitInteractive)) return hitInteractive;
    return null;
  }

  function checkOverlap() {
    const findings = [];
    const items = [...document.querySelectorAll(INTERACTIVE)].filter(visible).slice(0, 400);
    for (const element of items) {
      const rect = element.getBoundingClientRect();
      const x = rect.left + rect.width / 2;
      const y = rect.top + rect.height / 2;
      const cover = coveringControl(element, document.elementFromPoint(x, y));
      if (cover) findings.push({ selector: describe(element), detail: `中心点被 ${describe(cover)} 盖住` });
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
    const bases = baseBackdrops();
    for (const element of textElements()) {
      if (element.closest("[disabled],[aria-disabled='true']")) continue;
      const color = getComputedStyle(element).color;
      const fg = parseColor(color);
      const behind = fg ? backdrops(element, bases) : null;
      // 认不出的颜色格式不再静默跳过（那等于放行），报出来让人补 parseColor。
      if (!fg || behind.unparsed) {
        findings.push({ selector: describe(element), detail: `无法解析颜色：${fg ? behind.unparsed : color}` });
        continue;
      }
      const worst = Math.min(...behind.list.map((bg) => contrast(blend(fg, bg), bg)));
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
    helpers: { parseColor, blend, contrast, luminance, compositeBackdrops, coveringControl },
    /** 只跑检查 7 的磨砂部分；run.mjs 切 html.no-glass（应用自己的「关闭磨砂」开关）后单独调用。 */
    transparency: () => checkTransparency(),
    /** 还没开始的 CSS 过渡 / 动画个数。窗口被遮挡时浏览器不出帧，过渡一直停在起点，计算样式还是旧值。 */
    pendingAnimations: () => document.getAnimations().filter((animation) => animation.pending).length,
    async run({ allow = [], motion = false, transparency = false } = {}) {
      const type = checkType();
      const native = checkNative();
      return {
        url: location.pathname + location.search,
        viewport: `${innerWidth}x${innerHeight}`,
        theme: document.documentElement.dataset.theme ?? "light",
        // 取证用：页面是否可见、跑检查时还有几个过渡没开始（> 0 说明计算样式可能还是切换前的旧值）。
        visibility: document.visibilityState,
        pendingAnimations: document.getAnimations().filter((animation) => animation.pending).length,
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
