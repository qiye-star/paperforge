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
