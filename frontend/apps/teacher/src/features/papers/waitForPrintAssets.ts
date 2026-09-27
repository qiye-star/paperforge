/**
 * 打印前置：等 `root` 里全部 `<img>` 加载完（成功或失败）+ 字体就绪 + 两帧动画帧，再让调用方决定要不要
 * `window.print()`（docs/rebuild/12 Task 13）。「宁可不打，不印空白」——调用方看 `failed` 决定是否继续，
 * 这里本身不弹窗、不重试。
 *
 * - 已经 `complete` 的图（`naturalWidth > 0`）立即算完成；否则等它的 `load`/`error` 事件。
 * - `onProgress` 在开始时以及每张图片结束时各调用一次，用于工具条「正在加载题图 x / y」的进度文案。
 * - `document.fonts?.ready`：测试环境（happy-dom）没有 `document.fonts`，可选链直接跳过。
 * - 双 `requestAnimationFrame`：等浏览器至少画完一帧，图片刚解码完但还没上屏时 `window.print()`
 *   偶发印出空白页（旧系统的已知坑）。
 * - `timeoutMs`（默认 60 秒）兜底：图片长期挂起（网络问题）时不无限等下去；超时按「未完成的都算失败」处理。
 */
export async function waitForPrintAssets(
  root: HTMLElement,
  options: { timeoutMs?: number; onProgress?: (loaded: number, total: number) => void } = {},
): Promise<{ failed: number; total: number }> {
  const images = Array.from(root.querySelectorAll("img"));
  let loaded = 0;
  let failed = 0;
  const tick = () => options.onProgress?.(loaded, images.length);
  const one = (img: HTMLImageElement) =>
    new Promise<void>((resolve) => {
      const done = (ok: boolean) => {
        loaded += 1;
        if (!ok) failed += 1;
        tick();
        resolve();
      };
      if (img.complete) {
        done(img.naturalWidth > 0);
        return;
      }
      img.addEventListener("load", () => done(true), { once: true });
      img.addEventListener("error", () => done(false), { once: true });
    });
  tick();
  const all = Promise.all(images.map(one)).then(async () => {
    await document.fonts?.ready;
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  });
  const timeout = new Promise<"timeout">((resolve) => setTimeout(() => resolve("timeout"), options.timeoutMs ?? 60_000));
  const result = await Promise.race([all, timeout]);
  return { failed: result === "timeout" ? images.length - loaded + failed : failed, total: images.length };
}
