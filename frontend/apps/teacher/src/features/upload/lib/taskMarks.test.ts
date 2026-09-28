import { describe, expect, it } from "vitest";

import { describeTask, type QueueTask } from "../components/UploadTaskRow";
import { markForTask } from "./taskMarks";

function server(status: QueueTask["serverStatus"]): QueueTask {
  return { key: "d", fileName: "a.pdf", documentId: "d", result: null, progress: null, serverStatus: status };
}

describe("markForTask（规格 6.6 的表）", () => {
  it.each([
    ["uploading", "queued", "muted"],
    ["extracting", "running", "muted"],
    ["reviewing", "attention", "attention"],
    ["complete", "done", "success"],
    ["failed", "notice", "notice"],
  ] as const)("服务端 %s → %s / %s", (status, kind, tone) => {
    const task = server(status);
    expect(markForTask(task, describeTask(task))).toMatchObject({ kind, tone });
  });

  it("本机进行中 → running；已入队识题 → done；等待模型 / 页面保护 / 查重 → notice", () => {
    const running: QueueTask = { key: "a", fileName: "a.pdf", documentId: null, result: null, progress: { stage: "rendering", pageNumber: 2, pageCount: 8 } as QueueTask["progress"] };
    expect(markForTask(running, describeTask(running)).kind).toBe("running");
    const queued: QueueTask = { ...running, progress: null, result: { status: "completed", documentId: "d", pageCount: 8 } as QueueTask["result"] };
    expect(markForTask(queued, describeTask(queued))).toMatchObject({ kind: "done", tone: "success" });
    for (const status of ["waiting_model", "page_locked", "duplicate_name", "duplicate_content", "deduped", "failed"] as const) {
      const task: QueueTask = { ...running, progress: null, result: { status, documentId: "d", pageCount: 8 } as QueueTask["result"] };
      expect(markForTask(task, describeTask(task))).toMatchObject({ kind: "notice", tone: "notice" });
    }
  });

  it("label 就是状态词（朗读用）", () => {
    const task = server("reviewing");
    expect(markForTask(task, describeTask(task)).label).toBe("待审核");
  });
});
