// @vitest-environment happy-dom
/**
 * `QueueView` 的渲染契约（T13）——合并"当前批次"与"服务端已保存的文档"两个来源。
 *
 * 四条要求：
 * 1. 本地批次行 + `GET /documents` 行都能渲染；本地已有同一 `documentId` 的服务端行不重复渲染。
 * 2. `waiting_model` 是**静止态不是失败**——给重试按钮与"不会重复上传"的说明，且不得出现通用
 *    错误文案/样式（docs/rebuild/10 §1.5）。
 * 3. `page_locked` 用 §三 那条逐字文案，并保留重试入口（重试安全，但覆盖仍需新建试卷）。
 * 4. `?resume=:documentId` 命中的行加高亮（`aria-current` + `.is-resumed`），别的行不受影响。
 * 5. **队列暂停 / 继续**控件与队列同屏：`paused` 只读权威值（决定哪个按钮可点），失败行内呈现。
 *
 * 组件里有 react-router 的 `<Link>`，所以整棵渲染在 `<MemoryRouter>` 里；断言只看文字/`href`/
 * `aria-current`，不看内部结构。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router";

import type { components, DocumentListItem, DocumentListStatus } from "@jianti/api-client";

// `ContentKind` 在 api-client 里没有具名 alias——照 `UploadTaskRow.tsx` 的做法从生成契约取。
type ContentKind = components["schemas"]["ContentKind"];

import { QueueView } from "./QueueView";
import type { QueueTask } from "./UploadTaskRow";
import type {
  FilePipelineResult,
  FilePipelineStatus,
  FileProgress,
  PipelineError,
} from "../lib/runFilePipeline";

function pipelineResult(over: {
  status: FilePipelineStatus;
  fileName: string;
  documentId?: string | null;
  pageCount?: number | null;
  error?: PipelineError | null;
}): FilePipelineResult {
  return {
    status: over.status,
    fileName: over.fileName,
    documentId: over.documentId ?? null,
    pageCount: over.pageCount ?? null,
    uploadedPages: 0,
    xobjects: { encoded: 0, degraded: 0 },
    error: over.error ?? null,
  };
}

function task(over: {
  key: string;
  fileName: string;
  documentId?: string | null;
  result?: FilePipelineResult | null;
  progress?: FileProgress | null;
  serverStatus?: DocumentListStatus | null;
  contentKind?: ContentKind | null;
  pageCount?: number | null;
}): QueueTask {
  return {
    key: over.key,
    fileName: over.fileName,
    documentId: over.documentId ?? null,
    result: over.result ?? null,
    progress: over.progress ?? null,
    serverStatus: over.serverStatus ?? null,
    contentKind: over.contentKind ?? null,
    pageCount: over.pageCount ?? null,
  };
}

function serverDoc(over: {
  id: string;
  name: string;
  status: DocumentListStatus;
  contentKind?: ContentKind | null;
  pageCount?: number;
}): DocumentListItem {
  return {
    id: over.id,
    name: over.name,
    status: over.status,
    contentKind: over.contentKind ?? null,
    pageCount: over.pageCount ?? 3,
    createdAt: "2026-09-25T00:00:00+00:00",
  };
}

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => {
    root.unmount();
  });
  container.remove();
  vi.clearAllMocks();
});

async function renderQueue(props: Parameters<typeof QueueView>[0]): Promise<void> {
  await act(async () => {
    root.render(
      createElement(MemoryRouter, null, createElement(QueueView, props)),
    );
  });
}

const COMPLETED = task({
  key: "试卷A.pdf",
  fileName: "试卷A.pdf",
  documentId: "doc-1",
  result: pipelineResult({
    status: "completed",
    fileName: "试卷A.pdf",
    documentId: "doc-1",
    pageCount: 3,
  }),
});

const RUNNING = task({
  key: "试卷B.pdf",
  fileName: "试卷B.pdf",
  progress: { fileName: "试卷B.pdf", stage: "uploading_page", pageNumber: 2, pageCount: 5 },
});

describe("QueueView 合并两个来源", () => {
  it("本地批次与 GET /documents 的行都在，且同一文档不重复渲染", async () => {
    await renderQueue({
      tasks: [COMPLETED, RUNNING],
      serverDocuments: [
        serverDoc({ id: "doc-1", name: "试卷A.pdf", status: "extracting" }),
        serverDoc({
          id: "doc-2",
          name: "试卷C.pdf",
          status: "reviewing",
          contentKind: "questions_only",
        }),
      ],
      onImportAnswers: () => {},
    });

    const text = container.textContent ?? "";
    expect(text).toContain("当前批次");
    expect(text).toContain("已保存的文档");
    // 本地行：终态与进行中进度都渲染。
    expect(text).toContain("已入队识题");
    expect(text).toContain("上传页面");
    expect(text).toContain("第 2/5 页");
    // 服务端行：刷新后仍在处理的文档。
    expect(text).toContain("试卷C.pdf");
    expect(text).toContain("待审核");

    // doc-1 同时在本地与服务端列表里——本地行更精确，服务端那份不再出现。
    const occurrences = text.split("试卷A.pdf").length - 1;
    expect(occurrences).toBe(1);
    expect(container.querySelectorAll(".upload-task")).toHaveLength(3);
  });

  it("questions_only 的服务端行给「导入答案」入口", async () => {
    await renderQueue({
      tasks: [],
      serverDocuments: [
        serverDoc({
          id: "doc-2",
          name: "试卷C.pdf",
          status: "reviewing",
          contentKind: "questions_only",
        }),
      ],
      onImportAnswers: () => {},
    });
    const importButton = container.querySelector<HTMLButtonElement>(".upload-task-import");
    expect(importButton?.textContent).toBe("导入答案");
  });

  it("什么都没有时给空态，而不是空列表", async () => {
    await renderQueue({ tasks: [], serverDocuments: [] });
    expect(container.textContent).toContain("还没有上传记录");
  });
});

describe("waiting_model 行（静止态，不是通用错误）", () => {
  const waiting = task({
    key: "答案.pdf",
    fileName: "答案.pdf",
    documentId: "doc-9",
    result: pipelineResult({
      status: "waiting_model",
      fileName: "答案.pdf",
      documentId: "doc-9",
      pageCount: 3,
    }),
  });

  it("给专属文案与重试入口，并说清重试不会重复上传", async () => {
    const onRetry = vi.fn();
    await renderQueue({ tasks: [waiting], serverDocuments: [], onRetry });

    const text = container.textContent ?? "";
    expect(text).toContain("等待模型配置");
    expect(text).toContain("原卷与页面图已保存");
    expect(text).toContain("配好模型后点「重试」即可，不会重复上传原卷与页面图。");

    const row = container.querySelector(".upload-task");
    expect(row?.className).toContain("warning");
    expect(row?.className).not.toContain("error");
    // 不能落进"上传失败"那条通用分支。
    expect(text).not.toContain("上传失败");

    const retry = container.querySelector<HTMLButtonElement>(".upload-task-retry");
    expect(retry?.textContent).toBe("重试");
    await act(async () => {
      retry?.click();
    });
    expect(onRetry).toHaveBeenCalledWith("答案.pdf");
  });

  it("文档已经建好时给审核台链接（/documents/:id/review）", async () => {
    await renderQueue({ tasks: [waiting], serverDocuments: [] });
    const link = container.querySelector(".upload-task-review");
    expect(link?.getAttribute("href")).toBe("/documents/doc-9/review");
  });
});

describe("page_locked 行", () => {
  it("用 §三 的逐字文案，并保留重试（覆盖该页仍需新建试卷）", async () => {
    const onRetry = vi.fn();
    await renderQueue({
      tasks: [
        task({
          key: "重传.pdf",
          fileName: "重传.pdf",
          documentId: "doc-9",
          result: pipelineResult({
            status: "page_locked",
            fileName: "重传.pdf",
            documentId: "doc-9",
            error: {
              code: "page_content_locked",
              message: "第 3 页已有识别结果，不能用不同图片覆盖；请新建试卷重新上传",
              pageNumber: 3,
            },
          }),
        }),
      ],
      serverDocuments: [],
      onRetry,
    });

    const text = container.textContent ?? "";
    expect(text).toContain("第 3 页已有识别结果，不能用不同图片覆盖；请新建试卷重新上传");
    expect(text).not.toContain("上传失败");
    const retry = container.querySelector<HTMLButtonElement>(".upload-task-retry");
    expect(retry).not.toBeNull();
    await act(async () => {
      retry?.click();
    });
    expect(onRetry).toHaveBeenCalledWith("重传.pdf");
  });
});

describe("?resume=:documentId 的高亮", () => {
  const first = task({
    key: "A.pdf",
    fileName: "A.pdf",
    documentId: "doc-1",
    result: pipelineResult({ status: "waiting_model", fileName: "A.pdf", documentId: "doc-1" }),
  });
  const second = task({
    key: "B.pdf",
    fileName: "B.pdf",
    documentId: "doc-2",
    result: pipelineResult({ status: "completed", fileName: "B.pdf", documentId: "doc-2" }),
  });

  it("命中的那一行加高亮，别的行不受影响", async () => {
    await renderQueue({
      tasks: [first, second],
      serverDocuments: [],
      highlightDocumentId: "doc-1",
      onRetry: () => {},
    });

    const rows = [...container.querySelectorAll(".upload-task")];
    expect(rows).toHaveLength(2);
    expect(rows[0]!.className).toContain("is-resumed");
    expect(rows[0]!.getAttribute("aria-current")).toBe("true");
    expect(rows[1]!.className).not.toContain("is-resumed");
    expect(rows[1]!.getAttribute("aria-current")).toBeNull();
  });

  it("没有 ?resume= 时（页面传 null）谁都不高亮", async () => {
    await renderQueue({
      tasks: [first, second],
      serverDocuments: [],
      highlightDocumentId: null,
      onRetry: () => {},
    });
    expect(container.querySelectorAll(".is-resumed")).toHaveLength(0);
    expect(container.querySelectorAll("[aria-current]")).toHaveLength(0);
  });
});

describe("队列暂停 / 继续", () => {
  it("运行中：暂停可点、继续置灰，点了只回调", async () => {
    const onPause = vi.fn();
    const onResume = vi.fn();
    await renderQueue({ tasks: [], serverDocuments: [], paused: false, onPause, onResume });

    expect(container.querySelector("[data-queue-controls]")).not.toBeNull();
    expect(container.textContent).toContain("队列运行中");
    const pause = container.querySelector<HTMLButtonElement>("[data-queue-pause]")!;
    const resume = container.querySelector<HTMLButtonElement>("[data-queue-resume]")!;
    expect(pause.disabled).toBe(false);
    expect(resume.disabled).toBe(true);

    await act(async () => {
      pause.click();
    });
    expect(onPause).toHaveBeenCalledTimes(1);
    expect(onResume).not.toHaveBeenCalled();
  });

  it("已暂停：继续可点、暂停置灰，并显示暂停原因", async () => {
    const onPause = vi.fn();
    const onResume = vi.fn();
    await renderQueue({
      tasks: [],
      serverDocuments: [],
      paused: true,
      pauseReason: "教师手动暂停",
      onPause,
      onResume,
    });

    expect(container.textContent).toContain("队列已暂停");
    expect(container.textContent).toContain("暂停原因：教师手动暂停");
    const pause = container.querySelector<HTMLButtonElement>("[data-queue-pause]")!;
    const resume = container.querySelector<HTMLButtonElement>("[data-queue-resume]")!;
    expect(pause.disabled).toBe(true);
    expect(resume.disabled).toBe(false);

    await act(async () => {
      resume.click();
    });
    expect(onResume).toHaveBeenCalledTimes(1);
    expect(onPause).not.toHaveBeenCalled();
  });

  it("请求进行中时两个按钮都禁用，失败时行内呈现错误", async () => {
    await renderQueue({
      tasks: [],
      serverDocuments: [],
      paused: false,
      pausePending: true,
      resumePending: false,
      error: "暂停失败：服务端 500",
      onPause: () => {},
      onResume: () => {},
    });

    expect(container.querySelector<HTMLButtonElement>("[data-queue-pause]")!.disabled).toBe(true);
    expect(container.querySelector<HTMLButtonElement>("[data-queue-resume]")!.disabled).toBe(true);
    const alert = container.querySelector('[role="alert"]')!;
    expect(alert.textContent).toContain("暂停失败：服务端 500");
  });

  it("不传回调就完全不渲染这块（旧调用点不受影响）", async () => {
    await renderQueue({ tasks: [], serverDocuments: [] });
    expect(container.querySelector("[data-queue-controls]")).toBeNull();
  });
});
