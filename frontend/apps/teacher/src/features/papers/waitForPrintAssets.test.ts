// @vitest-environment happy-dom
/**
 * `waitForPrintAssets`（docs/rebuild/12 Task 13）：已完成 / 后加载 / 出错 / 超时四种图片状态，
 * 以及 `onProgress` 的调用序列。
 */
import { afterEach, describe, expect, it, vi } from "vitest";

import { waitForPrintAssets } from "./waitForPrintAssets";

function fakeImg(state: { complete: boolean; naturalWidth?: number }): HTMLImageElement {
  const img = document.createElement("img");
  Object.defineProperty(img, "complete", { value: state.complete, configurable: true });
  Object.defineProperty(img, "naturalWidth", { value: state.naturalWidth ?? 0, configurable: true });
  return img;
}

function makeRoot(...images: HTMLImageElement[]): HTMLElement {
  const root = document.createElement("div");
  for (const img of images) root.appendChild(img);
  return root;
}

afterEach(() => {
  vi.useRealTimers();
});

describe("waitForPrintAssets", () => {
  it("图片已经 complete 且有宽度时立即算完成，failed 为 0", async () => {
    const root = makeRoot(fakeImg({ complete: true, naturalWidth: 400 }), fakeImg({ complete: true, naturalWidth: 200 }));

    const result = await waitForPrintAssets(root);

    expect(result).toEqual({ failed: 0, total: 2 });
  });

  it("complete 但 naturalWidth 为 0（已知坏图）算失败", async () => {
    const root = makeRoot(fakeImg({ complete: true, naturalWidth: 0 }));

    const result = await waitForPrintAssets(root);

    expect(result).toEqual({ failed: 1, total: 1 });
  });

  it("未完成的图片等 load 事件，成功后才算数", async () => {
    const img = fakeImg({ complete: false });
    const root = makeRoot(img);

    const pending = waitForPrintAssets(root);
    img.dispatchEvent(new Event("load"));
    const result = await pending;

    expect(result).toEqual({ failed: 0, total: 1 });
  });

  it("图片 error 事件算失败，但仍然 resolve（不 reject）", async () => {
    const img = fakeImg({ complete: false });
    const root = makeRoot(img);

    const pending = waitForPrintAssets(root);
    img.dispatchEvent(new Event("error"));
    const result = await pending;

    expect(result).toEqual({ failed: 1, total: 1 });
  });

  it("onProgress 先以 (0, total) 调用一次，随后每张图片结束各调用一次", async () => {
    const imgA = fakeImg({ complete: false });
    const imgB = fakeImg({ complete: false });
    const root = makeRoot(imgA, imgB);
    const calls: Array<[number, number]> = [];

    const pending = waitForPrintAssets(root, { onProgress: (loaded, total) => calls.push([loaded, total]) });
    imgA.dispatchEvent(new Event("load"));
    imgB.dispatchEvent(new Event("error"));
    await pending;

    expect(calls).toEqual([
      [0, 2],
      [1, 2],
      [2, 2],
    ]);
  });

  it("超时：一直不 load/error 的图片，到 timeoutMs 后按未完成全部算失败", async () => {
    vi.useFakeTimers();
    const img = fakeImg({ complete: false }); // 永远不触发 load/error
    const root = makeRoot(img);

    const pending = waitForPrintAssets(root, { timeoutMs: 1_000 });
    await vi.advanceTimersByTimeAsync(1_000);
    const result = await pending;

    expect(result).toEqual({ failed: 1, total: 1 });
  });

  it("超时：部分图片已经加载完，超时后未完成的那些按失败算", async () => {
    vi.useFakeTimers();
    const done = fakeImg({ complete: true, naturalWidth: 400 });
    const stuck = fakeImg({ complete: false });
    const root = makeRoot(done, stuck);

    const pending = waitForPrintAssets(root, { timeoutMs: 500 });
    await vi.advanceTimersByTimeAsync(500);
    const result = await pending;

    expect(result).toEqual({ failed: 1, total: 2 });
  });

  it("没有图片时立即返回 { failed: 0, total: 0 }", async () => {
    const root = makeRoot();

    const result = await waitForPrintAssets(root);

    expect(result).toEqual({ failed: 0, total: 0 });
  });
});
