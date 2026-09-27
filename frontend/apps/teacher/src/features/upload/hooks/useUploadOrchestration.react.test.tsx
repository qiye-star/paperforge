// @vitest-environment happy-dom
/**
 * `useUploadOrchestration` **React 壳**层的契约——T12 只测到了它下面的非 React 核心
 * （`runUploadBatch`，见隔壁 `useUploadOrchestration.test.ts`），壳层此前没有覆盖：
 *
 * 1. **`setConcurrency` 的转发**：hook 暴露的 `setConcurrency` 必须把值转发给**正在跑的**
 *    controller（不只是更新"下一次"的初始值）。断言方式与那一层一致——假 `hash` 自增/自减
 *    在途计数，"可观测的在途数量"同步上升，不看 controller 内部字段。
 * 2. **SSE 绑定**：`activeDocumentId` 一变就 `useDocumentEvents(documentId)`。`useDocumentEvents`
 *    是 `@jianti/api-client` 的导出、且 hook 没有把 `createEventSource` 透传出来，所以这里
 *    `vi.mock` 掉它本身（不注入假 EventSource），断言"绑到了哪个文档 id"。
 * 3. **选中的模型配置透传**（findings fix round 1）：`options.profileId` 必须进到
 *    `POST /documents/{id}/queue` 的请求体；没选则省略该键。
 * 4. **`run(files, {allowDuplicate})` 透传**（docs/rebuild/10f）：「仍然上传 / 仍然识别」这一跳在 hook 层，
 *    注册与入队两个请求体都要带上；同批里一份被同名拦下，其余照常走完、SSE 绑正常那份。
 *
 * 用一个最小的 `FileSource` 假体而不是真 `File`：本测试要的是"进入 hash 的数目"这个**同步可
 * 观测**的并发代理，`File` 的 `arrayBuffer()` 何时 resolve 会引入不必要的时序不确定性。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

import type {
  ConfirmOriginalUploadResult,
  DocumentCreateRequest,
  DocumentCreateResult,
  ModelProfileList,
  QueueDocumentRequest,
  QueueDocumentResult,
  UploadTicket,
} from "@jianti/api-client";
import { useDocumentEvents } from "@jianti/api-client";

import { useUploadOrchestration, type UploadOrchestration } from "./useUploadOrchestration";
import type { TextParseResult } from "../hooks/buildTextParseResult";
import type {
  FilePipelineDeps,
  FileSource,
  PipelinePdfDocument,
  PipelinePdfPage,
} from "../lib/runFilePipeline";

// 只换掉 `useDocumentEvents` 本身（hook 没把 `createEventSource` 透传出来，注入假 EventSource
// 的缝在这里不存在），其余导出照旧——所以用 `vi.importActual` 拿真实模块再盖一个字段。
// 不用 `importOriginal<typeof import(...)>()` 是因为 eslint 的 `consistent-type-imports`
// 禁止 `import()` 类型注解。
vi.mock("@jianti/api-client", async () => {
  const actual = await vi.importActual<Record<string, unknown>>("@jianti/api-client");
  return { ...actual, useDocumentEvents: vi.fn() };
});

const useDocumentEventsMock = vi.mocked(useDocumentEvents);

const EMPTY_PAGE = {} as unknown as PipelinePdfPage;

/** 最小 `FileSource` 假体——名字 + 一个立刻 resolve 的 `arrayBuffer`。 */
function fileSource(name: string): FileSource {
  return { name, arrayBuffer: async () => new ArrayBuffer(0) } as unknown as FileSource;
}

function files(count: number): FileSource[] {
  return Array.from({ length: count }, (_, index) => fileSource(`f${index}.pdf`));
}

let container: HTMLDivElement;
let root: Root;
let queryClient: QueryClient;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
});

afterEach(async () => {
  await act(async () => {
    root.unmount();
  });
  container.remove();
  vi.clearAllMocks();
});

/** 把 hook 的当前返回值交给测试——每次渲染都刷新。 */
const latest: { value: UploadOrchestration | null } = { value: null };

function Harness({
  deps,
  profileId,
  concurrency,
}: {
  deps: Partial<FilePipelineDeps>;
  profileId?: string | null;
  concurrency?: number;
}) {
  latest.value = useUploadOrchestration({ deps, profileId, concurrency });
  return null;
}

async function mount(
  deps: Partial<FilePipelineDeps>,
  profileId?: string | null,
  concurrency?: number,
): Promise<void> {
  await act(async () => {
    root.render(
      createElement(
        QueryClientProvider,
        { client: queryClient },
        createElement(Harness, { deps, profileId, concurrency }),
      ),
    );
  });
}

describe("setConcurrency 转发给正在跑的批次", () => {
  it("批次进行中调它立刻重开槽位（可观测的在途数量）", async () => {
    let active = 0;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });

    await mount({
      // `hash` 是每个文件的第一个 IO 接缝——卡在这里就是在途，正好当并发代理。
      hash: async () => {
        active += 1;
        await gate;
        active -= 1;
        return "a".repeat(64);
      },
      // gate 放开后立刻失败收敛（不碰真实 pdfjs / 网络），整批照常跑完。
      openPdf: async () => {
        throw Object.assign(new Error("不是有效的 PDF"), { code: "invalid_pdf" });
      },
    });

    let runPromise!: Promise<unknown>;
    await act(async () => {
      runPromise = latest.value!.run(files(6));
    });

    // 默认并发 2（`DEFAULT_UPLOAD_CONCURRENCY`）——构造完就已经有 2 个在途。
    expect(active).toBe(2);

    await act(async () => {
      latest.value!.setConcurrency(3);
    });
    expect(active).toBe(3);

    // 上界钳制到 100；这里只有 6 份文件，所以最多到 6。
    await act(async () => {
      latest.value!.setConcurrency(1e9);
    });
    expect(active).toBe(6);

    // 下界钳制不会把并发变成 0（那会让整批永远不动）。
    await act(async () => {
      latest.value!.setConcurrency(0);
    });
    expect(active).toBe(6);

    await act(async () => {
      release();
      await runPromise;
    });

    expect(active).toBe(0);
    expect(latest.value!.results).toHaveLength(6);
    expect(latest.value!.results.map((result) => result?.status)).toEqual([
      "failed",
      "failed",
      "failed",
      "failed",
      "failed",
      "failed",
    ]);
  });
});

describe("面板显示的并发值同步进 hook（findings fix round 2，finding #3）", () => {
  it("外部并发值变化后，新批次按新值跑——而不是只改了面板", async () => {
    let active = 0;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });

    const deps: Partial<FilePipelineDeps> = {
      hash: async () => {
        active += 1;
        await gate;
        active -= 1;
        return "a".repeat(64);
      },
      openPdf: async () => {
        throw Object.assign(new Error("不是有效的 PDF"), { code: "invalid_pdf" });
      },
    };

    // 页面最初显示服务端缺省 2。
    await mount(deps, undefined, 2);

    // 轮询 / 首次 SSE 快照把显示值改成 5——必须同步进 hook，否则下一批还是按挂载时的 2 跑。
    await mount(deps, undefined, 5);

    let runPromise!: Promise<unknown>;
    await act(async () => {
      runPromise = latest.value!.run(files(6));
    });
    expect(active).toBe(5);

    await act(async () => {
      release();
      await runPromise;
    });
    expect(latest.value!.results).toHaveLength(6);
  });
});

describe("SSE 绑定", () => {
  it("排队成功的文档 id 一路喂给 useDocumentEvents；没有就绑 null", async () => {
    const { deps } = queueingDeps();

    await mount(deps);

    // 还没有在跑的文档——绑 null（`useSseWithPollingFallback(null)` 是 no-op）。
    expect(latest.value!.activeDocumentId).toBeNull();
    expect(useDocumentEventsMock).toHaveBeenLastCalledWith(null);

    let results: unknown;
    await act(async () => {
      results = await latest.value!.run([fileSource("试卷.pdf")]);
    });

    // 每份文件都走完 → 最后一个 completed 的 documentId 成为绑定目标。
    expect((results as Array<{ status: string }>).map((result) => result.status)).toEqual([
      "completed",
    ]);
    expect(latest.value!.activeDocumentId).toBe(DOC_ID);
    expect(useDocumentEventsMock).toHaveBeenLastCalledWith(DOC_ID);
  });
});

// ── 选中的模型配置透传（findings fix round 1） ─────────────────

const DOC_ID = "doc-7";

/**
 * 一份"能一路走到入队"的最小假 deps：`numPages: 0` 所以不渲染任何页，模型列表里有一个启用配置，
 * 于是每份文件都走到 `queueDocument`。`queueDocument` 是 spy，用来断言入队请求体。
 */
function queueingDeps(): {
  deps: Partial<FilePipelineDeps>;
  queueDocument: ReturnType<typeof vi.fn>;
} {
  const queueDocument = vi.fn(
    async (_documentId: string, _body: QueueDocumentRequest): Promise<QueueDocumentResult> => ({
      documentId: DOC_ID,
      queued: true,
    }),
  );
  const deps: Partial<FilePipelineDeps> = {
    hash: async () => "b".repeat(64),
    openPdf: async (): Promise<PipelinePdfDocument> => ({
      numPages: 0,
      getPage: async () => EMPTY_PAGE,
    }),
    createDocument: async (): Promise<DocumentCreateResult> => ({
      documentId: DOC_ID,
      dedup: false,
      status: "uploading",
    }),
    uploadOriginal: async () => ({ key: "orig-key" }) as unknown as UploadTicket,
    confirmUpload: async (): Promise<ConfirmOriginalUploadResult> => ({
      documentId: DOC_ID,
      status: "uploading",
    }),
    renderPages: async () => {},
    buildTextParseResult: () => ({}) as TextParseResult,
    fetchModelProfiles: async () =>
      ({ items: [{ enabled: true }], defaultProfileId: null }) as unknown as ModelProfileList,
    queueDocument,
  };
  return { deps, queueDocument };
}

/**
 * 报告 Concern 1：`ModelSelectPanel` 选出来的 `profileId` 必须真的进到
 * `POST /documents/{id}/queue` 的请求体里——否则模型选择 UI 只是装饰，服务端永远挑默认。
 * `runFilePipeline` 本来就支持 `profileId`（`RunFilePipelineInput`），缺的是 hook → `run()`
 * 这一跳的透传，所以这两条钉在 hook 层。
 */
describe("选中的模型配置透传给入队请求", () => {
  it("选了 profile 时，queue 请求体带上 profileId", async () => {
    const { deps, queueDocument } = queueingDeps();
    await mount(deps, "profile-9");

    await act(async () => {
      await latest.value!.run([fileSource("试卷.pdf")]);
    });

    expect(queueDocument).toHaveBeenCalledTimes(1);
    const [documentId, body] = queueDocument.mock.calls[0]!;
    expect(documentId).toBe(DOC_ID);
    expect(body.profileId).toBe("profile-9");
  });

  it("没选时省略该键（由服务端挑默认），不是显式 null", async () => {
    const { deps, queueDocument } = queueingDeps();
    await mount(deps);

    await act(async () => {
      await latest.value!.run([fileSource("试卷.pdf")]);
    });

    expect(queueDocument).toHaveBeenCalledTimes(1);
    const [, body] = queueDocument.mock.calls[0]!;
    expect(body).not.toHaveProperty("profileId");
  });
});

describe("导入查重：run(files, {allowDuplicate}) 透传（10f）", () => {
  function spiedDeps() {
    const { deps, queueDocument } = queueingDeps();
    const createDocument = vi.fn(
      async (body: DocumentCreateRequest): Promise<DocumentCreateResult> => {
        if (body.name === "同名.pdf" && !body.allowDuplicateName) {
          throw Object.assign(new Error("该文档已上传"), {
            code: "duplicate_document_name",
            extra: { existingDocumentId: "doc-old", existingStatus: "complete", sameNameCount: 1 },
          });
        }
        return { documentId: DOC_ID, dedup: false, status: "uploading" };
      },
    );
    return { deps: { ...deps, createDocument }, createDocument, queueDocument };
  }

  it("「仍然上传 / 仍然识别」：allowDuplicate: true 进注册与入队两个请求体", async () => {
    const { deps, createDocument, queueDocument } = spiedDeps();
    await mount(deps);

    await act(async () => {
      await latest.value!.run([fileSource("同名.pdf")], { allowDuplicate: true });
    });

    expect(createDocument.mock.calls[0]![0].allowDuplicateName).toBe(true);
    expect(queueDocument.mock.calls[0]![1].allowDuplicateContent).toBe(true);
    expect(latest.value!.results.map((result) => result?.status)).toEqual(["completed"]);
  });

  it("缺省 run(files)：两处都是 false；同批一份同名被拦下，另一份照常走完且 SSE 绑它", async () => {
    const { deps, createDocument, queueDocument } = spiedDeps();
    await mount(deps);

    await act(async () => {
      await latest.value!.run([fileSource("同名.pdf"), fileSource("正常.pdf")]);
    });

    expect(createDocument).toHaveBeenCalledTimes(2);
    for (const [body] of createDocument.mock.calls) expect(body.allowDuplicateName).toBe(false);
    expect(queueDocument).toHaveBeenCalledTimes(1);
    expect(queueDocument.mock.calls[0]![1].allowDuplicateContent).toBe(false);
    expect(latest.value!.results.map((result) => result?.status)).toEqual([
      "duplicate_name",
      "completed",
    ]);
    expect(latest.value!.activeDocumentId).toBe(DOC_ID);
  });
});
