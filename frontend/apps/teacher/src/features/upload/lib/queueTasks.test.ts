/**
 * 队列行累积表的三个纯函数。回归点：同名文件再跑一轮（重试 / 再次拖入）时，行在新一轮的
 * 进度到达后必须显示进度，而不是上一轮留下的终态结果——`describeTask` 先看 result 再看
 * progress，旧 result 不清掉就会一直显示「上传失败」直到新结果落地（验收时实测到的）。
 */
import { describe, expect, it } from "vitest";

import { describeTask, type QueueTask } from "../components/UploadTaskRow";
import type { FilePipelineResult, FileProgress } from "./runFilePipeline";
import { mergeProgress, mergeResults, resetTasksForRun } from "./queueTasks";

function failedResult(fileName: string): FilePipelineResult {
  return {
    status: "failed",
    fileName,
    documentId: "doc-1",
    pageCount: 8,
    uploadedPages: 2,
    xobjects: { encoded: 0, degraded: 0 },
    error: { code: "pipeline_error", message: "Failed to fetch" },
    duplicate: null,
  } as FilePipelineResult;
}

function progressFor(fileName: string): FileProgress {
  return { fileName, stage: "uploading_page", pageCount: 8, pageNumber: 3, uploadedPages: 2 } as FileProgress;
}

describe("resetTasksForRun", () => {
  it("清掉即将重跑文件的旧结果与旧进度，保留 documentId", () => {
    const previous = mergeResults(new Map<string, QueueTask>(), [failedResult("a.pdf")]);
    const next = resetTasksForRun(previous, ["a.pdf"]);
    const task = next.get("a.pdf");
    expect(task?.result).toBeNull();
    expect(task?.progress).toBeNull();
    expect(task?.documentId).toBe("doc-1");
  });

  it("不碰本轮不跑的其它行", () => {
    const previous = mergeResults(new Map<string, QueueTask>(), [failedResult("a.pdf"), failedResult("b.pdf")]);
    const next = resetTasksForRun(previous, ["a.pdf"]);
    expect(next.get("b.pdf")?.result?.status).toBe("failed");
  });

  it("本轮的新文件建一行空任务", () => {
    const next = resetTasksForRun(new Map(), ["new.pdf"]);
    expect(next.get("new.pdf")).toMatchObject({ fileName: "new.pdf", result: null, progress: null });
  });
});

describe("重跑时行显示新一轮进度（回归）", () => {
  it("旧的「上传失败」在新进度到达后不再遮住进度", () => {
    let tasks = mergeResults(new Map<string, QueueTask>(), [failedResult("a.pdf")]);
    tasks = resetTasksForRun(tasks, ["a.pdf"]);
    tasks = mergeProgress(tasks, { "a.pdf": progressFor("a.pdf") });
    const view = describeTask(tasks.get("a.pdf")!);
    expect(view.state).toBe("running");
    expect(view.label).toBe("上传页面");
  });
});

// ── 导入查重三态（docs/rebuild/10f §2.3 的表） ──────────────────

/** 本地 9月27日 11:57 / 10:49、9月26日 17:45 的 UTC ISO 串——说明文字里的时间与运行时区无关。 */
const AT_1157 = new Date(2026, 8, 27, 11, 57).toISOString();
const AT_1049 = new Date(2026, 8, 27, 10, 49).toISOString();
const AT_1745 = new Date(2026, 8, 26, 17, 45).toISOString();

function resultOf(over: Partial<FilePipelineResult> & Pick<FilePipelineResult, "status">): FilePipelineResult {
  return {
    fileName: "2021答案.pdf",
    documentId: null,
    pageCount: 20,
    uploadedPages: 0,
    xobjects: { encoded: 0, degraded: 0 },
    error: null,
    duplicate: null,
    ...over,
  };
}

function viewOf(result: FilePipelineResult) {
  return describeTask(mergeResults(new Map<string, QueueTask>(), [result]).get(result.fileName)!);
}

describe("describeTask：导入查重三态", () => {
  it("deduped：「该文档已上传」+ 新文案，只给「查看已有的」，不给重试", () => {
    const view = viewOf(resultOf({ status: "deduped", documentId: "doc-old" }));
    expect(view.state).toBe("deduped");
    expect(view.label).toBe("该文档已上传");
    expect(view.detail).toBe("同一个文件此前已导入，未重复处理");
    expect(view.retryable).toBe(false);
    expect(view.duplicate).toEqual({
      viewExistingId: "doc-old",
      allowDuplicateLabel: null,
      useExisting: null,
    });
  });

  it("duplicate_name：说明带文件名 / 时间 / 状态词 / 同名份数，给「查看已有的」与「仍然上传」", () => {
    const view = viewOf(
      resultOf({
        status: "duplicate_name",
        duplicate: {
          kind: "name",
          existing: { documentId: "doc-old", name: "2021答案.pdf", status: "complete", createdAt: AT_1157 },
          sameNameCount: 3,
        },
      }),
    );
    expect(view.state).toBe("duplicate");
    expect(view.label).toBe("该文档已上传");
    expect(view.detail).toBe("《2021答案.pdf》9月27日 11:57 上传，已入库；同名共 3 份");
    expect(view.retryable).toBe(false);
    expect(view.duplicate).toEqual({
      viewExistingId: "doc-old",
      allowDuplicateLabel: "仍然上传",
      useExisting: null,
    });
  });

  it("duplicate_name 且已有那份是 uploading：「上次没有传完」，只给「仍然上传」", () => {
    const view = viewOf(
      resultOf({
        status: "duplicate_name",
        duplicate: {
          kind: "name",
          existing: { documentId: "doc-old", name: "2021答案.pdf", status: "uploading", createdAt: AT_1745 },
          sameNameCount: 1,
        },
      }),
    );
    expect(view.label).toBe("该文档已上传");
    expect(view.detail).toBe("同名文档上次没有传完（9月26日 17:45）");
    expect(view.duplicate?.viewExistingId).toBeNull();
    expect(view.duplicate?.allowDuplicateLabel).toBe("仍然上传");
  });

  it("duplicate_content：说明带页数，「用已有的」删这次上传、打开已有的，另给「仍然识别」", () => {
    const view = viewOf(
      resultOf({
        status: "duplicate_content",
        documentId: "doc-new",
        uploadedPages: 20,
        duplicate: {
          kind: "content",
          existing: { documentId: "doc-old", name: "2021答案.pdf", status: "complete", createdAt: AT_1049 },
          matchedPages: 20,
          comparedPages: 20,
        },
      }),
    );
    expect(view.state).toBe("duplicate");
    expect(view.label).toBe("内容与已有文档相同");
    expect(view.detail).toBe("与《2021答案.pdf》（9月27日 10:49 上传，已入库）相同：20/20 页一致");
    expect(view.retryable).toBe(false);
    expect(view.duplicate).toEqual({
      viewExistingId: null,
      allowDuplicateLabel: "仍然识别",
      useExisting: { documentId: "doc-new", existingDocumentId: "doc-old" },
    });
  });

  it("extra 里缺已有文档 id 时，依赖它的按钮不给（只留「仍然识别」）", () => {
    const view = viewOf(
      resultOf({
        status: "duplicate_content",
        documentId: "doc-new",
        duplicate: {
          kind: "content",
          existing: { documentId: null, name: null, status: null, createdAt: null },
          matchedPages: null,
          comparedPages: null,
        },
      }),
    );
    expect(view.duplicate?.useExisting).toBeNull();
    expect(view.duplicate?.allowDuplicateLabel).toBe("仍然识别");
  });

  it("三种状态都不是失败", () => {
    for (const status of ["deduped", "duplicate_name", "duplicate_content"] as const) {
      const view = viewOf(resultOf({ status, documentId: "doc-x" }));
      expect(view.state).not.toBe("failed");
      expect(view.label).not.toContain("失败");
    }
  });
});
