/**
 * 文件级批处理核心的契约测试——docs/plan/10 §2.3（并发）、§2.7、docs/rebuild/10 §1.4。
 *
 * 测的是非 React 的 `runUploadBatch()`（`useUploadOrchestration` 的批处理层），所以不需要
 * jsdom、不需要 React Query。两件事：
 *
 * 1. **`setConcurrency` 批次中途调也立刻生效**——断言方式是"可观测的在途数量"，不是 controller
 *    的内部字段：假 `runFile` 自增/自减一个 `active` 计数器，构造完（初始并发 1）就该只有 1 个
 *    在途，`setConcurrency(3)` 之后同步变成 3。这也顺带覆盖了 `normalizeUploadConcurrency`
 *    的下界钳制（`setConcurrency(0)` 不会把并发变成 0 而卡死整批）。
 * 2. **最后一道永不-abort 的网**：`runFile` 万一 reject，`settle()` 把它翻成一个 `failed`
 *    标记结果。控制器只要收到一次 rejection 就会 `rejectPromise` 中止整批，所以这条必须成立。
 */
import { describe, expect, it } from "vitest";

import { runUploadBatch } from "./useUploadOrchestration";
import type { FilePipelineResult } from "../lib/runFilePipeline";

function ok(fileName: string): FilePipelineResult {
  return {
    status: "completed",
    fileName,
    documentId: `doc-${fileName}`,
    pageCount: 1,
    uploadedPages: 1,
    xobjects: { encoded: 0, degraded: 0 },
    error: null,
    duplicate: null,
  };
}

function files(count: number): File[] {
  return Array.from({ length: count }, (_, index) => new File(["x"], `f${index}.pdf`));
}

describe("动态并发", () => {
  it("setConcurrency 在批次进行中调立刻生效（可观测：在途数量同步上升）", async () => {
    let active = 0;
    let peak = 0;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });

    const batch = runUploadBatch({
      files: files(6),
      concurrency: 1,
      runFile: async (file) => {
        active += 1;
        peak = Math.max(peak, active);
        await gate;
        active -= 1;
        return ok(file.name);
      },
    });

    // `launch()` 是同步执行的：构造完就已经有一个文件在途。
    expect(active).toBe(1);
    expect(peak).toBe(1);

    // 下界钳制——0/NaN 都不会把并发变成 0（那会让整批永远不动）。
    batch.setConcurrency(0);
    expect(active).toBe(1);

    // 中途提高：立刻重开槽位，同步看到 3 个在途。
    batch.setConcurrency(3);
    expect(active).toBe(3);
    expect(peak).toBe(3);

    // 上界钳制到 100；这里只有 6 份文件，所以最多也只能到 6。
    batch.setConcurrency(1e9);
    expect(active).toBe(6);
    expect(peak).toBe(6);

    release();
    const results = await batch.promise;

    expect(active).toBe(0);
    expect(results.map((result) => result.fileName)).toEqual([
      "f0.pdf",
      "f1.pdf",
      "f2.pdf",
      "f3.pdf",
      "f4.pdf",
      "f5.pdf",
    ]);
  });
});

describe("永不 abort 的兜底", () => {
  it("runFile reject 被翻成 failed 标记结果，整批照常跑完", async () => {
    const batch = runUploadBatch({
      files: [new File(["a"], "a.pdf"), new File(["b"], "b.pdf"), new File(["c"], "c.pdf")],
      concurrency: 2,
      runFile: async (file) => {
        if (file.name === "b.pdf") {
          throw Object.assign(new Error("存储写入失败"), { code: "storage_failed" });
        }
        return ok(file.name);
      },
    });

    const results = await batch.promise;

    expect(results.map((result) => result.status)).toEqual(["completed", "failed", "completed"]);
    expect(results[1]!.fileName).toBe("b.pdf");
    expect(results[1]!.error).toEqual({ code: "storage_failed", message: "存储写入失败" });
    expect(results[1]!.documentId).toBeNull();
  });
});

describe("结果顺序", () => {
  it("onResult 带着与输入对齐的 index 回调；结果数组仍按输入顺序", async () => {
    const seen: Array<[string, number]> = [];
    const batch = runUploadBatch({
      files: [new File(["a"], "a.pdf"), new File(["b"], "b.pdf")],
      concurrency: 2,
      runFile: async (file, index) => {
        // 让第 0 份后完成——onResult 的 index 不该被"完成顺序"带偏。
        if (index === 0) await new Promise((resolve) => setTimeout(resolve, 0));
        return ok(file.name);
      },
      onResult: (result, index) => seen.push([result.fileName, index]),
    });

    const results = await batch.promise;

    expect(seen).toEqual([
      ["b.pdf", 1],
      ["a.pdf", 0],
    ]);
    expect(results.map((result) => result.fileName)).toEqual(["a.pdf", "b.pdf"]);
  });
});
