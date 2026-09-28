// @vitest-environment happy-dom
/**
 * `UploadPage` 的答案补录深链入口——`?answerImport={documentId}`（Task F0 / task-F0-brief.md §3，
 * 出自 Task 16 的范围）。
 *
 * 页面挂载后：这个 id 若出现在 `visibleDocumentIds`（本地批次 + `GET /documents` 两路合并）里，
 * 就调用一次 `setAnswerTargetId(id)` 打开答案补录弹窗，随后把 `answerImport` 参数从 URL 里去掉
 * （`replace: true`，不影响其他参数，比如 `?resume=`）；id 不在可见文档里时整段忽略，不报错、
 * 也不打开弹窗。
 *
 * 页面本身接了一堆 `@jianti/api-client` 查询与本地编排 hook（上传/答案导入/查重/配对检测），
 * 这里全部换成桩（照 `ModelUsagePage.test.tsx` 的写法：`vi.mock` 整个模块 + `importActual`
 * 保留其余导出），只让 `useDocumentList` 给出这次深链要用到的服务端文档列表。
 *
 * 09c：页面用上了 @jianti/ui 的对话框 / 动效组件（挂载改用 `createUiMount`，答案补录弹窗 portal 到 body，
 * 按标题用 `queryDialog` 找）；服务端识题进度读 `qk.documentProgress` 缓存（`useQueries`），所以外面多包一层
 * `QueryClientProvider`（空缓存，不发请求）。末尾新增 09c §6.2 / §6.4 的两条：页头摘要计数、导入面板默认开合。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createElement, type ReactElement } from "react";
import { MemoryRouter, Route, Routes, useLocation } from "react-router";

import { createUiMount, queryDialog, type UiMounted } from "@jianti/ui/test-utils";

import {
  useBindUnknownAnswer,
  useDocument,
  useDocumentList,
  useModelProfiles,
  usePauseQueue,
  useQueueEvents,
  useQueueOverview,
  useResumeQueue,
  useSetQueueConcurrency,
  type DocumentListItem,
} from "@jianti/api-client";

import { UploadPage } from "./UploadPage";
import { useAnswerImportOrchestration } from "./hooks/useAnswerImportOrchestration";
import { useDiscardDuplicateUpload } from "./hooks/useDiscardDuplicateUpload";
import { usePairDetection } from "./hooks/usePairDetection";
import { useUploadOrchestration } from "./hooks/useUploadOrchestration";
import { useAnswerQuestionOptions } from "./lib/answerImportQuestions";
import { IMPORT_OPEN_KEY } from "./lib/importOpen";

vi.mock("@jianti/api-client", async () => {
  const actual = await vi.importActual<Record<string, unknown>>("@jianti/api-client");
  return {
    ...actual,
    useBindUnknownAnswer: vi.fn(),
    useDocument: vi.fn(),
    useDocumentList: vi.fn(),
    useModelProfiles: vi.fn(),
    usePauseQueue: vi.fn(),
    useQueueEvents: vi.fn(),
    useQueueOverview: vi.fn(),
    useResumeQueue: vi.fn(),
    useSetQueueConcurrency: vi.fn(),
  };
});

vi.mock("./hooks/useAnswerImportOrchestration", () => ({ useAnswerImportOrchestration: vi.fn() }));
vi.mock("./hooks/useDiscardDuplicateUpload", () => ({ useDiscardDuplicateUpload: vi.fn() }));
vi.mock("./hooks/usePairDetection", () => ({ usePairDetection: vi.fn() }));
vi.mock("./hooks/useUploadOrchestration", () => ({ useUploadOrchestration: vi.fn() }));
vi.mock("./lib/answerImportQuestions", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return { ...actual, useAnswerQuestionOptions: vi.fn() };
});

const mocked = {
  bindUnknownAnswer: vi.mocked(useBindUnknownAnswer),
  document: vi.mocked(useDocument),
  documentList: vi.mocked(useDocumentList),
  modelProfiles: vi.mocked(useModelProfiles),
  pauseQueue: vi.mocked(usePauseQueue),
  queueEvents: vi.mocked(useQueueEvents),
  queueOverview: vi.mocked(useQueueOverview),
  resumeQueue: vi.mocked(useResumeQueue),
  setQueueConcurrency: vi.mocked(useSetQueueConcurrency),
  answerImport: vi.mocked(useAnswerImportOrchestration),
  discardDuplicate: vi.mocked(useDiscardDuplicateUpload),
  pairDetection: vi.mocked(usePairDetection),
  uploadOrchestration: vi.mocked(useUploadOrchestration),
  answerQuestionOptions: vi.mocked(useAnswerQuestionOptions),
};

/** 六个字段（`DocumentListItemOut`）——`QueueView` 的服务端行画像最小集合。 */
function documentItem(over: Partial<DocumentListItem> & { id: string; name: string }): DocumentListItem {
  return {
    contentKind: "with_answers",
    createdAt: "2026-01-01T00:00:00Z",
    pageCount: 2,
    status: "reviewing",
    ...over,
  };
}

function queryResult<T>(data: T, over: Record<string, unknown> = {}) {
  return { data, isLoading: false, isError: false, isPending: false, error: null, ...over };
}

function mutationResult(over: Record<string, unknown> = {}) {
  return { mutate: vi.fn(), mutateAsync: vi.fn(), isPending: false, error: null, reset: vi.fn(), ...over };
}

let container: HTMLDivElement;
let mounted: UiMounted;
/** 挂载后观察到的最后一次路由位置——断言 `answerImport` 参数确实被摘掉、其余参数保留。 */
let lastLocationSearch: string | null;

function LocationProbe(): ReactElement {
  const location = useLocation();
  lastLocationSearch = location.search;
  return createElement("output", { "data-location-search": location.search });
}

beforeEach(() => {
  lastLocationSearch = null;
  window.localStorage.removeItem(IMPORT_OPEN_KEY);

  mocked.bindUnknownAnswer.mockReturnValue(
    mutationResult() as unknown as ReturnType<typeof useBindUnknownAnswer>,
  );
  mocked.documentList.mockReturnValue(
    queryResult({
      items: [documentItem({ id: "doc-1", name: "期中卷.pdf" })],
      pagination: { page: 1, pageSize: 100, pageCount: 1, total: 1 },
    }) as unknown as ReturnType<typeof useDocumentList>,
  );
  // 默认没有深链目标不在可见列表里的场景——大多数用例走不到这条 `useDocument` 回退。
  mocked.document.mockReturnValue(
    queryResult(undefined, { isError: false }) as unknown as ReturnType<typeof useDocument>,
  );
  mocked.modelProfiles.mockReturnValue(
    queryResult({ items: [], defaultProfileId: null }) as unknown as ReturnType<typeof useModelProfiles>,
  );
  mocked.pauseQueue.mockReturnValue(mutationResult() as unknown as ReturnType<typeof usePauseQueue>);
  mocked.resumeQueue.mockReturnValue(mutationResult() as unknown as ReturnType<typeof useResumeQueue>);
  mocked.setQueueConcurrency.mockReturnValue(
    mutationResult() as unknown as ReturnType<typeof useSetQueueConcurrency>,
  );
  mocked.queueOverview.mockReturnValue(
    queryResult({ concurrency: 2, paused: false, pauseReason: null }) as unknown as ReturnType<
      typeof useQueueOverview
    >,
  );
  mocked.queueEvents.mockReturnValue(undefined as unknown as ReturnType<typeof useQueueEvents>);

  mocked.answerImport.mockReturnValue({
    isRunning: false,
    result: null,
    progress: null,
    run: vi.fn(),
    reset: vi.fn(),
  });
  mocked.discardDuplicate.mockReturnValue(
    mutationResult() as unknown as ReturnType<typeof useDiscardDuplicateUpload>,
  );
  mocked.pairDetection.mockReturnValue({ groups: [], unpaired: [], hasPairs: false });
  mocked.uploadOrchestration.mockReturnValue({
    results: [],
    progress: {},
    isRunning: false,
    activeDocumentId: null,
    run: vi.fn(),
    setConcurrency: vi.fn(),
    reset: vi.fn(),
  });
  mocked.answerQuestionOptions.mockReturnValue(
    queryResult([]) as unknown as ReturnType<typeof useAnswerQuestionOptions>,
  );

  mounted = createUiMount();
  container = mounted.container;
});

afterEach(async () => {
  await mounted.unmount();
  vi.clearAllMocks();
});

async function renderAt(entry: string): Promise<void> {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  await mounted.render(
    createElement(
      QueryClientProvider,
      { client: queryClient },
      createElement(
        MemoryRouter,
        { initialEntries: [entry] },
        createElement(
          Routes,
          null,
          createElement(Route, { path: "/", element: createElement(UploadPage) }),
        ),
        createElement(LocationProbe),
      ),
    ),
  );
}

/** 答案补录弹窗（09c 起是 @jianti/ui 的 Dialog，portal 到 body，按标题找）。 */
function dialog(): HTMLElement | null {
  return queryDialog("答案卷补充导入");
}

function documentsReturn(items: DocumentListItem[]): void {
  mocked.documentList.mockReturnValue(
    queryResult({
      items,
      pagination: { page: 1, pageSize: 100, pageCount: 1, total: items.length },
    }) as unknown as ReturnType<typeof useDocumentList>,
  );
}

describe("UploadPage · ?answerImport= 深链", () => {
  it("id 在可见文档里：打开答案补录弹窗、定位到该文档，并把参数从 URL 里摘掉（保留 resume）", async () => {
    await renderAt("/?answerImport=doc-1&resume=doc-1");

    const opened = dialog();
    expect(opened).not.toBeNull();
    expect(opened?.textContent).toContain("期中卷.pdf");

    expect(lastLocationSearch).not.toContain("answerImport");
    expect(lastLocationSearch).toContain("resume=doc-1");
  });

  it("id 不在可见文档里：整段忽略，弹窗不打开", async () => {
    await renderAt("/?answerImport=doc-unknown");

    expect(dialog()).toBeNull();
  });

  it("id 不在最近 100 份里，但 GET /documents/{id} 查得到（final-review-C I1）：仍打开弹窗，用查到的文档名，参数照样摘掉", async () => {
    mocked.document.mockReturnValue(
      queryResult({ id: "doc-old", name: "老卷子.pdf" }) as unknown as ReturnType<typeof useDocument>,
    );

    await renderAt("/?answerImport=doc-old&resume=doc-old");

    const opened = dialog();
    expect(opened).not.toBeNull();
    expect(opened?.textContent).toContain("老卷子.pdf");
    expect(lastLocationSearch).not.toContain("answerImport");
    expect(lastLocationSearch).toContain("resume=doc-old");
    // 只在确认它不在可见列表里之后才去查——查的正是这个 id。
    expect(mocked.document).toHaveBeenCalledWith("doc-old");
  });

  it("id 不在最近 100 份里，GET /documents/{id} 也 404：静默忽略，不开弹窗，参数照样摘掉", async () => {
    mocked.document.mockReturnValue(
      queryResult(undefined, { isError: true, error: new Error("not found") }) as unknown as ReturnType<
        typeof useDocument
      >,
    );

    await renderAt("/?answerImport=doc-gone&resume=doc-gone");

    expect(dialog()).toBeNull();
    expect(lastLocationSearch).not.toContain("answerImport");
    expect(lastLocationSearch).toContain("resume=doc-gone");
  });
});

describe("UploadPage · 09c 页头与导入面板", () => {
  it("页头标题「工作台」；摘要的两个计数来自服务端文档状态（reviewing；uploading + extracting）", async () => {
    documentsReturn([
      documentItem({ id: "d-1", name: "甲.pdf", status: "reviewing" }),
      documentItem({ id: "d-2", name: "乙.pdf", status: "reviewing" }),
      documentItem({ id: "d-3", name: "丙.pdf", status: "extracting" }),
      documentItem({ id: "d-4", name: "丁.pdf", status: "uploading" }),
      documentItem({ id: "d-5", name: "戊.pdf", status: "complete" }),
    ]);
    await renderAt("/");

    expect(container.querySelector("h1")?.textContent).toBe("工作台");
    expect(container.textContent).not.toContain("工作台 / 导入试卷");
    const pips = [...container.querySelectorAll(".ui-page-summary .pip")].map((pip) => pip.textContent);
    expect(pips).toEqual(["2 份待审核", "2 份正在识题"]);
    expect(container.querySelector(".queue-chip")?.textContent).toContain("队列运行中");
  });

  it("没有任何文档也没有本机任务时导入面板默认展开（不管记忆）；有文档时按记忆收起", async () => {
    window.localStorage.setItem(IMPORT_OPEN_KEY, "closed");
    documentsReturn([]);
    await renderAt("/");
    const toggle = [...container.querySelectorAll<HTMLButtonElement>(".ui-page-actions button")].find((button) =>
      button.textContent?.includes("导入试卷"),
    )!;
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    expect(toggle.getAttribute("aria-controls")).toBe("import-panel");
    expect(container.querySelector("#import-panel")).not.toBeNull();
    expect(container.querySelector(".upload-start")?.textContent).toBe("开始上传 0 份");

    await mounted.unmount();
    mounted = createUiMount();
    container = mounted.container;
    documentsReturn([documentItem({ id: "d-1", name: "甲.pdf" })]);
    await renderAt("/");
    expect(container.querySelector("#import-panel")).toBeNull();
  });
});
