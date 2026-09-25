// @vitest-environment happy-dom
/**
 * `ModelSelectPanel` 的**展示值**与上传请求的**实际值**必须是同一个（findings fix round 2，
 * finding #2）。
 *
 * 面板在没有显式选择时会显示第一个已启用配置，但那个回退值此前没有上报给页面——页面
 * `selectedProfileId` 还是 `null`，队列请求因此省略 `profileId`，服务端改用自己那条**不一定等于
 * `enabled[0]`** 的链。表现就是"界面显示 A、实际用 B"。
 *
 * 这条测试把面板与 `useUploadOrchestration` 装在一起（就是 `UploadPage` 的极简版接线），断言
 * 面板 `select.value` 与入队请求体里的 `profileId` 是同一个值。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, createElement, Fragment, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

import type {
  ConfirmOriginalUploadResult,
  DocumentCreateResult,
  ModelProfile,
  ModelProfileList,
  QueueDocumentRequest,
  QueueDocumentResult,
  UploadTicket,
} from "@jianti/api-client";

import { ModelSelectPanel } from "./ModelSelectPanel";
import { useUploadOrchestration } from "../hooks/useUploadOrchestration";
import type { TextParseResult } from "../hooks/buildTextParseResult";
import type {
  FilePipelineDeps,
  FileSource,
  PipelinePdfDocument,
  PipelinePdfPage,
} from "../lib/runFilePipeline";

// `useUploadOrchestration` 绑的 SSE（`useDocumentEvents`）没有注入假 EventSource 的缝，happy-dom
// 里也没有真的 EventSource——只换掉它本身，其余导出照旧（与 hook 的 react 测试同一手法）。
vi.mock("@jianti/api-client", async () => {
  const actual = await vi.importActual<Record<string, unknown>>("@jianti/api-client");
  return { ...actual, useDocumentEvents: vi.fn() };
});

const EMPTY_PAGE = {} as unknown as PipelinePdfPage;
const DOC_ID = "doc-7";

function profile(id: string, displayName: string): ModelProfile {
  return {
    id,
    displayName,
    enabled: true,
    isMultimodal: true,
    provider: "openai",
    model: "gpt-4o",
  } as unknown as ModelProfile;
}

function fileSource(name: string): FileSource {
  return { name, arrayBuffer: async () => new ArrayBuffer(0) } as unknown as FileSource;
}

/** 一份"能一路走到入队"的最小假 deps——`numPages: 0` 所以不渲染任何页。 */
function wiringDeps(): {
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

let container: HTMLDivElement;
let root: Root;
let queryClient: QueryClient;
const runRef: { current: Promise<unknown> | null } = { current: null };

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  runRef.current = null;
});

afterEach(async () => {
  await act(async () => {
    root.unmount();
  });
  container.remove();
  vi.clearAllMocks();
});

/** `UploadPage` 的极简接线：面板选出的值同时喂给面板与上传编排，然后提供一个"开始上传"按钮。 */
function Harness({
  profiles,
  deps,
}: {
  profiles: readonly ModelProfile[];
  deps: Partial<FilePipelineDeps>;
}) {
  const [selectedProfileId, setSelectedProfileId] = useState<string | null>(null);
  const orchestration = useUploadOrchestration({ deps, profileId: selectedProfileId });

  return createElement(
    Fragment,
    null,
    createElement(ModelSelectPanel, {
      profiles,
      isLoading: false,
      hasError: false,
      selectedProfileId,
      onSelect: setSelectedProfileId,
    }),
    createElement(
      "button",
      {
        id: "start",
        onClick: () => {
          runRef.current = orchestration.run([fileSource("试卷.pdf")]);
        },
      },
      "开始上传",
    ),
  );
}

describe("面板显示哪个模型，入队就用哪个（findings fix round 2，finding #2）", () => {
  it("入队请求体里的 profileId 就是面板显示的那一个", async () => {
    const { deps, queueDocument } = wiringDeps();

    await act(async () => {
      root.render(
        createElement(
          QueryClientProvider,
          { client: queryClient },
          createElement(Harness, {
            profiles: [profile("p1", "主力模型"), profile("p2", "备用模型")],
            deps,
          }),
        ),
      );
    });

    // 没有显式选择时面板显示第一个已启用配置。
    const select = container.querySelector<HTMLSelectElement>("select");
    expect(select?.value).toBe("p1");

    await act(async () => {
      container.querySelector<HTMLButtonElement>("#start")?.click();
      await runRef.current;
    });

    expect(queueDocument).toHaveBeenCalledTimes(1);
    const [, body] = queueDocument.mock.calls[0]!;
    expect(body.profileId).toBe(select?.value);
    expect(body.profileId).toBe("p1");
  });
});
