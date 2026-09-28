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
 * 5. **队列暂停 / 继续**：09c §6.3 起挪到页头的 `QueuePopover`（那组用例搬到 `QueuePopover.test.tsx`），这里只断言
 *    `QueueView` 不再渲染它。
 * 6. **导入查重三态**（docs/rebuild/10f §2.3）：标题/说明/按钮逐条对表；都不是失败，不给通用「重试」
 *    与「查看审核」；按钮只回调（重跑 / 删除 + 跳转由页面做）。
 *
 * 组件里有 react-router 的 `<Link>`，所以整棵渲染在 `<MemoryRouter>` 里；断言只看文字/`href`/
 * `aria-current`，不看内部结构。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, createElement } from "react";
import { MemoryRouter } from "react-router";

import { createUiMount, type UiMounted } from "@jianti/ui/test-utils";

import type { components, DocumentListItem, DocumentListStatus } from "@jianti/api-client";

// `ContentKind` 在 api-client 里没有具名 alias——照 `UploadTaskRow.tsx` 的做法从生成契约取。
type ContentKind = components["schemas"]["ContentKind"];

import { QueueView } from "./QueueView";
import type { QueueTask } from "./UploadTaskRow";
import type { DuplicateInfo } from "../lib/duplicateDocument";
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
  duplicate?: DuplicateInfo | null;
}): FilePipelineResult {
  return {
    status: over.status,
    fileName: over.fileName,
    documentId: over.documentId ?? null,
    pageCount: over.pageCount ?? null,
    uploadedPages: 0,
    xobjects: { encoded: 0, degraded: 0 },
    error: over.error ?? null,
    duplicate: over.duplicate ?? null,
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

// 09c：行里用了 StatusMark / AnimatedItem / SegmentedControl（motion），挂载改用 @jianti/ui 的 createUiMount。
let container: HTMLDivElement;
let mounted: UiMounted;

beforeEach(() => {
  mounted = createUiMount();
  container = mounted.container;
});

afterEach(async () => {
  await mounted.unmount();
  vi.clearAllMocks();
});

async function renderQueue(props: Parameters<typeof QueueView>[0]): Promise<void> {
  await mounted.render(createElement(MemoryRouter, null, createElement(QueueView, props)));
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

describe("导入查重三态（10f）", () => {
  /** 本地 9月27日 11:57 / 10:49、9月26日 17:45 的 UTC ISO 串——与运行时区无关。 */
  const AT_1157 = new Date(2026, 8, 27, 11, 57).toISOString();
  const AT_1049 = new Date(2026, 8, 27, 10, 49).toISOString();
  const AT_1745 = new Date(2026, 8, 26, 17, 45).toISOString();

  const deduped = task({
    key: "2021答案.pdf",
    fileName: "2021答案.pdf",
    documentId: "doc-old",
    result: pipelineResult({ status: "deduped", fileName: "2021答案.pdf", documentId: "doc-old" }),
  });

  const sameName = task({
    key: "2021答案.pdf",
    fileName: "2021答案.pdf",
    result: pipelineResult({
      status: "duplicate_name",
      fileName: "2021答案.pdf",
      duplicate: {
        kind: "name",
        existing: { documentId: "doc-old", name: "2021答案.pdf", status: "complete", createdAt: AT_1157 },
        sameNameCount: 3,
      },
    }),
  });

  const sameNameUnfinished = task({
    key: "2021答案.pdf",
    fileName: "2021答案.pdf",
    result: pipelineResult({
      status: "duplicate_name",
      fileName: "2021答案.pdf",
      duplicate: {
        kind: "name",
        existing: { documentId: "doc-old", name: "2021答案.pdf", status: "uploading", createdAt: AT_1745 },
        sameNameCount: 1,
      },
    }),
  });

  const sameContent = task({
    key: "2021答案 (1).pdf",
    fileName: "2021答案 (1).pdf",
    documentId: "doc-new",
    result: pipelineResult({
      status: "duplicate_content",
      fileName: "2021答案 (1).pdf",
      documentId: "doc-new",
      duplicate: {
        kind: "content",
        existing: { documentId: "doc-old", name: "2021答案.pdf", status: "complete", createdAt: AT_1049 },
        matchedPages: 20,
        comparedPages: 20,
      },
    }),
  });

  function buttons(): string[] {
    return [...container.querySelectorAll(".upload-task-actions button, .upload-task-actions a")].map(
      (element) => element.textContent ?? "",
    );
  }

  function buttonNamed(label: string): HTMLButtonElement {
    const found = [...container.querySelectorAll<HTMLButtonElement>(".upload-task-actions button")].find(
      (button) => button.textContent === label,
    );
    if (!found) throw new Error(`找不到按钮「${label}」`);
    return found;
  }

  it("deduped：标题「该文档已上传」、新说明，只有「查看已有的」（站内链接到已有文档审核页）", async () => {
    await renderQueue({ tasks: [deduped], serverDocuments: [], onRetry: () => {} });

    const text = container.textContent ?? "";
    expect(text).toContain("该文档已上传");
    expect(text).toContain("同一个文件此前已导入，未重复处理");
    expect(text).not.toContain("已存在（已去重）");
    expect(buttons()).toEqual(["查看已有的"]);
    expect(container.querySelector(".upload-task-existing")?.getAttribute("href")).toBe(
      "/documents/doc-old/review",
    );
    // 「查看已有的」已经指向同一处——不再重复一个「查看审核」。
    expect(container.querySelector(".upload-task-review")).toBeNull();
  });

  it("duplicate_name：说明逐字对表，「查看已有的」+「仍然上传」，后者回调文件名", async () => {
    const onAllowDuplicate = vi.fn();
    await renderQueue({ tasks: [sameName], serverDocuments: [], onRetry: () => {}, onAllowDuplicate });

    const text = container.textContent ?? "";
    expect(text).toContain("该文档已上传");
    expect(text).toContain("《2021答案.pdf》9月27日 11:57 上传，已入库；同名共 3 份");
    expect(text).not.toContain("上传失败");
    expect(buttons()).toEqual(["查看已有的", "仍然上传"]);
    expect(container.querySelector(".upload-task-existing")?.getAttribute("href")).toBe(
      "/documents/doc-old/review",
    );
    const row = container.querySelector(".upload-task");
    expect(row?.className).toContain("warning");
    expect(row?.className).not.toContain("error");

    await act(async () => {
      buttonNamed("仍然上传").click();
    });
    expect(onAllowDuplicate).toHaveBeenCalledWith("2021答案.pdf");
  });

  it("duplicate_name 且已有那份没传完：「上次没有传完」，只有「仍然上传」", async () => {
    await renderQueue({
      tasks: [sameNameUnfinished],
      serverDocuments: [],
      onAllowDuplicate: () => {},
    });

    expect(container.textContent).toContain("同名文档上次没有传完（9月26日 17:45）");
    expect(buttons()).toEqual(["仍然上传"]);
  });

  it("duplicate_content：「用已有的」回调删除目标，「仍然识别」回调文件名；不给这次上传的「查看审核」", async () => {
    const onAllowDuplicate = vi.fn();
    const onUseExisting = vi.fn();
    await renderQueue({
      tasks: [sameContent],
      serverDocuments: [],
      onRetry: () => {},
      onAllowDuplicate,
      onUseExisting,
    });

    const text = container.textContent ?? "";
    expect(text).toContain("内容与已有文档相同");
    expect(text).toContain("与《2021答案.pdf》（9月27日 10:49 上传，已入库）相同：20/20 页一致");
    expect(buttons()).toEqual(["用已有的", "仍然识别"]);
    expect(container.querySelector(".upload-task-review")).toBeNull();

    await act(async () => {
      buttonNamed("用已有的").click();
    });
    expect(onUseExisting).toHaveBeenCalledWith({
      fileName: "2021答案 (1).pdf",
      documentId: "doc-new",
      existingDocumentId: "doc-old",
    });

    await act(async () => {
      buttonNamed("仍然识别").click();
    });
    expect(onAllowDuplicate).toHaveBeenCalledWith("2021答案 (1).pdf");
  });

  it("「用已有的」进行中置灰、失败时行内说明原因（只落在那一行）", async () => {
    await renderQueue({
      tasks: [sameContent, COMPLETED],
      serverDocuments: [],
      onAllowDuplicate: () => {},
      onUseExisting: () => {},
      useExistingPendingFileName: "2021答案 (1).pdf",
      useExistingError: { fileName: "2021答案 (1).pdf", message: "网络断开" },
    });

    expect(buttonNamed("处理中…").disabled).toBe(true);
    expect(buttonNamed("仍然识别").disabled).toBe(true);
    const alerts = container.querySelectorAll('[role="alert"]');
    expect(alerts).toHaveLength(1);
    expect(alerts[0]!.textContent).toContain("网络断开");
  });

  it("批次进行中「仍然上传」与「重试」一样置灰", async () => {
    await renderQueue({
      tasks: [sameName],
      serverDocuments: [],
      onAllowDuplicate: () => {},
      retryDisabled: true,
    });
    expect(buttonNamed("仍然上传").disabled).toBe(true);
  });

  it("同批里的查重行不影响其它行：正常完成的那一行照旧显示「已入队识题」与「查看审核」", async () => {
    await renderQueue({
      tasks: [sameName, COMPLETED],
      serverDocuments: [],
      onAllowDuplicate: () => {},
    });
    const rows = [...container.querySelectorAll(".upload-task")];
    expect(rows).toHaveLength(2);
    expect(rows[1]!.textContent).toContain("已入队识题");
    expect(rows[1]!.querySelector(".upload-task-review")?.getAttribute("href")).toBe("/documents/doc-1/review");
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

describe("队列暂停 / 继续（09c §6.3：挪到页头的 QueuePopover）", () => {
  it("QueueView 不再渲染队列控件（旧的顶部控件块已删除）", async () => {
    await renderQueue({ tasks: [], serverDocuments: [] });
    expect(container.querySelector("[data-queue-controls]")).toBeNull();
    expect(container.querySelector("[data-queue-pause]")).toBeNull();
    expect(container.querySelector("[data-queue-resume]")).toBeNull();
  });
});

describe("已保存的文档 · 状态页签（docs/rebuild/09b 第七节）", () => {
  const DOCS = [
    serverDoc({ id: "d-1", name: "待审一.pdf", status: "reviewing" }),
    serverDoc({ id: "d-2", name: "待审二.pdf", status: "reviewing" }),
    serverDoc({ id: "d-3", name: "识题中.pdf", status: "extracting" }),
    serverDoc({ id: "d-4", name: "已入库.pdf", status: "complete" }),
  ];
  const names = () => Array.from(container.querySelectorAll(".upload-task")).map((row) => row.textContent ?? "");
  const tab = (value: string) => container.querySelector<HTMLButtonElement>(`[data-doc-tab="${value}"]`);

  it("默认「全部」，页签带计数；没有失败文档时不出「失败」", async () => {
    await renderQueue({ tasks: [], serverDocuments: DOCS });
    expect(names()).toHaveLength(4);
    // 09c：页签换成 SegmentedControl（role=tab），选中态从 aria-pressed 改为 aria-selected。
    expect(tab("all")!.getAttribute("aria-selected")).toBe("true");
    expect(tab("reviewing")!.textContent).toBe("待审核2");
    expect(tab("working")!.textContent).toBe("识题中1");
    expect(tab("complete")!.textContent).toBe("已入库1");
    expect(tab("failed")).toBeNull();
  });

  it("点页签只显示该状态的文档，再点「全部」恢复", async () => {
    await renderQueue({ tasks: [], serverDocuments: DOCS });
    await act(async () => {
      tab("reviewing")!.click();
    });
    expect(names().map((text) => text.includes("待审"))).toEqual([true, true]);
    await act(async () => {
      tab("all")!.click();
    });
    expect(names()).toHaveLength(4);
  });

  it("有失败文档时出现「失败」页签", async () => {
    await renderQueue({ tasks: [], serverDocuments: [...DOCS, serverDoc({ id: "d-5", name: "坏卷.pdf", status: "failed" })] });
    expect(tab("failed")!.textContent).toBe("失败1");
  });
});

describe("09c §6.6 行的外观", () => {
  it("识题中的服务端行：有进度快照时显示「已识别 x / y 题」与确定进度，没有时是不定进度条", async () => {
    await renderQueue({
      tasks: [],
      serverDocuments: [
        serverDoc({ id: "d-1", name: "有快照.pdf", status: "extracting" }),
        serverDoc({ id: "d-2", name: "没快照.pdf", status: "extracting" }),
      ],
      serverProgress: new Map([["d-1", { done: 3, total: 10 }]]),
    });
    const [withSnapshot, without] = [...container.querySelectorAll(".upload-task")];
    expect(withSnapshot!.textContent).toContain("已识别 3 / 10 题");
    const bar = withSnapshot!.querySelector('[role="progressbar"]')!;
    expect(bar.getAttribute("aria-valuenow")).toBe("3");
    expect(bar.getAttribute("aria-valuemax")).toBe("10");
    expect(without!.textContent).toContain("模型正在识别题目");
    const indet = without!.querySelector('[role="progressbar"]')!;
    expect(indet.className).toContain("indet");
    expect(indet.getAttribute("aria-valuenow")).toBeNull();
  });

  it("状态标记朗读状态词；待审核行的「查看审核」是描边按钮，其余是文字按钮；下行有类型、页数与上传时间", async () => {
    await renderQueue({
      tasks: [],
      serverDocuments: [
        serverDoc({ id: "d-1", name: "待审.pdf", status: "reviewing", contentKind: "questions_only", pageCount: 8 }),
        serverDoc({ id: "d-2", name: "已入库.pdf", status: "complete" }),
      ],
    });
    const [reviewing, complete] = [...container.querySelectorAll(".upload-task")];
    expect(reviewing!.querySelector('[role="img"]')?.getAttribute("aria-label")).toBe("待审核");
    expect(reviewing!.querySelector(".upload-task-state")?.className).toContain("tone-attention");
    expect(reviewing!.querySelector(".upload-task-review")?.className).toContain("btn");
    expect(complete!.querySelector(".upload-task-review")?.className).toContain("linkish");
    const sub = reviewing!.querySelector(".upload-task-sub")!.textContent ?? "";
    expect(sub).toContain("只有试题");
    expect(sub).toContain("8 页");
    expect(sub).toContain("上传");
  });
});
