import { useEffect, useRef } from "react";

/**
 * canvas 点阵背景，鼠标靠近有惯性"冲击波"，参考 React Bits 的 Dot Grid 手写实现（零依赖——
 * 真实的 React Bits 版本要装 `gsap`，这里只要点阵 + 鼠标靠近提亮两个效果，手写一版 canvas
 * 动画就够，不必为此引入新的 npm 依赖）。
 *
 * 点的颜色是 `--accent`（`#3b5bdb`）的 RGB 分量，写死在这里而不是从 CSS 变量读——canvas 2D
 * context 的 fillStyle 不方便直接引用 CSS 自定义属性的透明度插值，两边改配色时要记得同步。
 *
 * 遵守 `prefers-reduced-motion`：用户开了减少动效时只画一帧静态点阵，不跑动画循环。
 */
const ACCENT_RGB = "59, 91, 219";

export function DotGridBackdrop({ className }: { className?: string }) {
  const canvasRef = useRef<HTMLCanvasElement>(null);

  useEffect(() => {
    const canvas = canvasRef.current;
    const ctx = canvas?.getContext("2d");
    if (!canvas || !ctx) return;

    const prefersReducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;

    let mx = -1000;
    let my = -1000;
    let t = 0;
    let raf = 0;
    let width = 0;
    let height = 0;
    const gap = 26;

    function resize() {
      const rect = canvas!.getBoundingClientRect();
      const dpr = window.devicePixelRatio || 1;
      width = rect.width;
      height = rect.height;
      canvas!.width = width * dpr;
      canvas!.height = height * dpr;
      ctx!.setTransform(dpr, 0, 0, dpr, 0, 0);
    }

    function handlePointerMove(event: PointerEvent) {
      const rect = canvas!.getBoundingClientRect();
      mx = event.clientX - rect.left;
      my = event.clientY - rect.top;
    }

    function drawFrame() {
      ctx!.clearRect(0, 0, width, height);
      for (let x = gap / 2; x < width; x += gap) {
        for (let y = gap / 2; y < height; y += gap) {
          const d = Math.hypot(x - mx, y - my);
          const ripple = prefersReducedMotion
            ? Math.max(0, 1 - d / 180) * 0.4
            : Math.max(0, 1 - d / 180) * (0.5 + 0.5 * Math.sin(t * 2 - d * 0.03));
          const r = 1.1 + ripple * 1.8;
          ctx!.beginPath();
          ctx!.fillStyle = `rgba(${ACCENT_RGB}, ${0.1 + ripple * 0.45})`;
          ctx!.arc(x, y, r, 0, Math.PI * 2);
          ctx!.fill();
        }
      }
    }

    function loop() {
      t += 0.02;
      drawFrame();
      raf = requestAnimationFrame(loop);
    }

    resize();
    drawFrame();
    window.addEventListener("resize", resize);
    window.addEventListener("pointermove", handlePointerMove);
    if (!prefersReducedMotion) raf = requestAnimationFrame(loop);

    return () => {
      cancelAnimationFrame(raf);
      window.removeEventListener("resize", resize);
      window.removeEventListener("pointermove", handlePointerMove);
    };
  }, []);

  return <canvas ref={canvasRef} className={`dot-grid-backdrop${className ? ` ${className}` : ""}`} aria-hidden="true" />;
}
