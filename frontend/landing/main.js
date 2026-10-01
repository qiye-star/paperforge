/* global window, document, setTimeout, IntersectionObserver */
/* 卷匠介绍页：截图轮播（左右切换 / 圆点 / 键盘 / 触摸滑动）+ 点击放大。无依赖。 */
(function () {
  "use strict";

  var reduce = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  var lightbox = document.getElementById("lightbox");
  var lbImg = lightbox.querySelector("img");
  var lbCap = lightbox.querySelector(".lb-cap");
  var lbCarousel = null;

  function Carousel(root) {
    var track = root.querySelector(".track");
    var slides = Array.prototype.slice.call(track.children);
    var imgs = slides.map(function (s) { return s.querySelector("img"); });
    var dotsBox = root.querySelector(".dots");
    var capText = root.querySelector(".cap-text");
    var count = root.querySelector(".count");
    var n = slides.length;
    var index = 0;
    var VISIBLE = 4; // 最前面一张 + 后面露出的三张

    // 每张卡片自带一条“浏览器标题栏”
    var url = root.getAttribute("data-url") || "";
    slides.forEach(function (s) {
      var bar = document.createElement("div");
      bar.className = "chrome";
      bar.innerHTML = "<span></span><span></span><span></span><em></em>";
      bar.querySelector("em").textContent = url;
      s.insertBefore(bar, s.firstChild);
    });

    // 圆点
    var dots = slides.map(function (_, i) {
      var b = document.createElement("button");
      b.type = "button";
      b.setAttribute("role", "tab");
      b.setAttribute("aria-label", "第 " + (i + 1) + " 张：" + imgs[i].alt.split("｜")[0]);
      b.addEventListener("click", function () { go(i); });
      dotsBox.appendChild(b);
      return b;
    });

    function paint() {
      slides.forEach(function (s, i) {
        var o = (i - index + n) % n; // 0 = 最前
        s.style.setProperty("--o", Math.min(o, VISIBLE - 1));
        s.setAttribute("data-o", o < VISIBLE ? String(o) : "far");
        if (o >= VISIBLE) s.setAttribute("data-far", ""); else s.removeAttribute("data-far");
        s.setAttribute("aria-hidden", String(o !== 0));
        s.style.zIndex = String(100 - o);
      });
      dots.forEach(function (d, i) { d.setAttribute("aria-selected", String(i === index)); });
      capText.textContent = imgs[index].alt;
      count.textContent = index + 1 + " / " + n;
    }

    function go(i) {
      index = (i + n) % n;
      paint();
    }

    root.querySelector(".prev").addEventListener("click", function () { go(index - 1); });
    root.querySelector(".next").addEventListener("click", function () { go(index + 1); });
    track.addEventListener("keydown", function (e) {
      if (e.key === "ArrowLeft") { e.preventDefault(); go(index - 1); }
      if (e.key === "ArrowRight") { e.preventDefault(); go(index + 1); }
    });

    // 点最前面一张 → 放大；点后面露出的卡片 → 拉到最前
    slides.forEach(function (s, i) {
      s.addEventListener("click", function () {
        if (dragged) return;
        if (i === index) openLightbox(api); else go(i);
      });
    });

    // 触摸 / 鼠标左右拖一下 → 上一张 / 下一张
    var startX = null;
    var dragged = false;
    track.addEventListener("pointerdown", function (e) { startX = e.clientX; dragged = false; });
    track.addEventListener("pointerup", function (e) {
      if (startX === null) return;
      var dx = e.clientX - startX;
      startX = null;
      if (Math.abs(dx) > 48) {
        dragged = true;
        go(index + (dx < 0 ? 1 : -1));
        setTimeout(function () { dragged = false; }, 0);
      }
    });
    track.addEventListener("pointercancel", function () { startX = null; });

    var api = { imgs: imgs, go: go, get index() { return index; } };
    paint();
    return api;
  }

  // ── 大图 ──
  function showInLightbox(api, i) {
    var n = api.imgs.length;
    var k = (i + n) % n;
    api.go(k); // 关闭后堆叠停在同一张
    lbImg.src = api.imgs[k].currentSrc || api.imgs[k].src;
    lbImg.alt = api.imgs[k].alt;
    lbCap.textContent = api.imgs[k].alt + "　" + (k + 1) + " / " + n;
  }
  function openLightbox(api) {
    lbCarousel = api;
    showInLightbox(api, api.index);
    if (!lightbox.open) lightbox.showModal();
  }
  lightbox.querySelector(".lb-close").addEventListener("click", function () { lightbox.close(); });
  lightbox.querySelector(".prev").addEventListener("click", function () { showInLightbox(lbCarousel, lbCarousel.index - 1); });
  lightbox.querySelector(".next").addEventListener("click", function () { showInLightbox(lbCarousel, lbCarousel.index + 1); });
  lightbox.addEventListener("click", function (e) { if (e.target === lightbox) lightbox.close(); }); // 点遮罩关闭
  lightbox.addEventListener("keydown", function (e) {
    if (e.key === "ArrowLeft") showInLightbox(lbCarousel, lbCarousel.index - 1);
    if (e.key === "ArrowRight") showInLightbox(lbCarousel, lbCarousel.index + 1);
  });

  Array.prototype.forEach.call(document.querySelectorAll("[data-carousel]"), Carousel);

  // ── 版本日志：点按钮开合，点外面 / Esc 关闭；看过一次后「新」标记不再出现 ──
  (function () {
    var root = document.querySelector("[data-changelog]");
    if (!root) return;
    var btn = root.querySelector(".log-btn");
    var panel = root.querySelector(".log-panel");
    var badge = root.querySelector(".log-new");
    var key = "jianti-landing-log-seen";
    var version = root.getAttribute("data-version");
    try {
      if (window.localStorage.getItem(key) === version) badge.hidden = true;
    } catch { /* 隐私模式 / 禁用存储：照常显示标记 */ }

    function setOpen(open) {
      panel.hidden = !open;
      btn.setAttribute("aria-expanded", String(open));
      if (open) {
        badge.hidden = true;
        try { window.localStorage.setItem(key, version); } catch { /* 同上 */ }
      }
    }
    btn.addEventListener("click", function () { setOpen(panel.hidden); });
    document.addEventListener("click", function (e) {
      if (!panel.hidden && !root.contains(e.target)) setOpen(false);
    });
    document.addEventListener("keydown", function (e) {
      if (e.key === "Escape" && !panel.hidden) { setOpen(false); btn.focus(); }
    });
  })();

  // 滚动进场（不支持 IntersectionObserver 时直接显示）
  var items = document.querySelectorAll(".end-copy, .carousel");
  if ("IntersectionObserver" in window && !reduce) {
    var io = new IntersectionObserver(function (entries) {
      entries.forEach(function (en) {
        if (en.isIntersecting) { en.target.classList.add("in"); io.unobserve(en.target); }
      });
    }, { threshold: 0.12 });
    items.forEach(function (el) { el.classList.add("reveal"); io.observe(el); });
  }
})();
