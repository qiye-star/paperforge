/**
 * 答案卷补充导入流水线的契约测试——docs/plan/10 §2.6、docs/rebuild/10 §2.6。
 *
 * 旧系统 `lib/client-answer-images.ts` 的四个取值（scale 1.45 / JPEG 0.88 / 最多 80 页 /
 * 60 MB）在这里逐条钉死；分批的四页一批、`importId` 跨批累计、只有最后一批 `final: true`
 * 也都用**完整请求体**断言。最后一条同样重要：答案卷是素材不是识题目标，**绝不入队**
 * （`queueDocument` / `fetchModelProfiles` 一次都不该被调到）。
 *
 * 和 `runFilePipeline.test.ts` 一样，全部接缝注入，不需要浏览器。
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

import type {
  AnswerImportBatchRequest,
  AnswerImportOut,
  ConfirmOriginalUploadResult,
  DocumentCreateResult,
  UploadTicket,
} from "@jianti/api-client";

import type { RenderedPage, RenderPdfOptions } from "../hooks/usePdfPageRenderer";
import { sha256Hex } from "./checksum";
import {
  ANSWER_IMPORT_BATCH_SIZE,
  ANSWER_JPEG_QUALITY,
  ANSWER_MAX_BYTES,
  ANSWER_MAX_PAGES,
  ANSWER_RENDER_SCALE,
  ANSWER_TOO_MANY_PAGES_MESSAGE,
  answerFileTooLargeMessage,
  chunkPageNumbers,
  runAnswerImportPipeline,
  type AnswerImportPipelineDeps,
} from "./runAnswerImportPipeline";
import type { PipelinePdfPage } from "./runFilePipeline";

const DOC_ID = "22222222-2222-2222-2222-222222222222";
const TARGET_ID = "33333333-3333-3333-3333-333333333333";
const FILE_SHA = "e".repeat(64);
const PX_WIDTH = 870;
const PX_HEIGHT = 1160;

/** 固定响应先声明成带类型的常量——内联字面量会被 `vi.fn` 的推断把 `status` 拓宽成 `string`。 */
const CREATE_RESULT: DocumentCreateResult = { documentId: DOC_ID, dedup: false, status: "uploading" };
const DEDUP_RESULT: DocumentCreateResult = { documentId: DOC_ID, dedup: true, status: "complete" };
const CONFIRM_RESULT: ConfirmOriginalUploadResult = { documentId: DOC_ID, status: "uploading" };

function ticket(key: string): UploadTicket {
  return { url: "https://minio.test/bucket", fields: { key }, key, maxBytes: 1024, method: "POST" };
}

function makeFile(name: string): File {
  return new File([`%PDF-1.7 ${name}`], name, { type: "application/pdf" });
}

/** 假造一个"体积超标"的文件，不真的分配 61 MB。`Blob.size` 是原型上的 getter，可被覆盖。 */
function oversizedFile(name: string, size: number): File {
  const file = makeFile(name);
  Object.defineProperty(file, "size", { value: size });
  return file;
}

function fakePage(): PipelinePdfPage {
  return {
    view: [0, 0, 600, 800],
    getTextContent: async () => ({ items: [] }),
    getOperatorList: async () => ({ fnArray: [], argsArray: [] }),
    objs: { get: () => undefined },
    getViewport: ({ scale }) => ({ width: 600 * scale, height: 800 * scale }),
    render: () => ({ promise: Promise.resolve() }),
  };
}

function batchResponse(importId: string, status: AnswerImportOut["status"]): AnswerImportOut {
  return {
    importId,
    status,
    matches: [],
    lowConfidenceNumbers: [],
    unknownNumbers: [],
    missingNumbers: [],
  };
}

interface Harness {
  deps: AnswerImportPipelineDeps;
  renderCalls: RenderPdfOptions[];
}

interface HarnessOptions {
  pageCount?: number;
  overrides?: Partial<AnswerImportPipelineDeps>;
}

function makeHarness(options: HarnessOptions = {}): Harness {
  const pageCount = options.pageCount ?? 1;
  const renderedPages: RenderedPage[] = Array.from({ length: pageCount }, (_, index) => ({
    pageNumber: index + 1,
    blob: new Blob([`answer-page-${index + 1}`], { type: "image/jpeg" }),
    width: PX_WIDTH,
    height: PX_HEIGHT,
  }));
  const renderCalls: RenderPdfOptions[] = [];
  let batchIndex = 0;

  const deps: AnswerImportPipelineDeps = {
    hash: vi.fn(async () => FILE_SHA),
    openPdf: vi.fn(async () => ({
      numPages: pageCount,
      getPage: vi.fn(async () => fakePage()),
    })),
    renderPages: vi.fn(async (renderOptions: RenderPdfOptions) => {
      renderCalls.push(renderOptions);
      for (const page of renderedPages) await renderOptions.onPage(page);
    }),
    buildPageArtifacts: vi.fn(async () => {
      throw new Error("答案卷不该提取路径 A 产物");
    }),
    buildTextParseResult: vi.fn(() => {
      throw new Error("答案卷不该装配 textParseResult");
    }),
    createDocument: vi.fn(async () => CREATE_RESULT),
    confirmUpload: vi.fn(async () => CONFIRM_RESULT),
    confirmPageUpload: vi.fn(async (_documentId: string, body: { pageNumber: number }) => ({
      id: `page-${body.pageNumber}`,
      pageNumber: body.pageNumber,
      storageKey: `documents/${DOC_ID}/pages/${body.pageNumber}.jpg`,
      width: PX_WIDTH,
      height: PX_HEIGHT,
    })),
    queueDocument: vi.fn(async () => {
      throw new Error("答案卷绝不入队");
    }),
    fetchModelProfiles: vi.fn(async () => {
      throw new Error("答案卷不该查模型配置");
    }),
    uploadOriginal: vi.fn(async () => ticket(`documents/${DOC_ID}/original.pdf`)),
    uploadPage: vi.fn(async (documentId: string, pageNumber: number, blob: Blob) => ({
      ticket: ticket(`documents/${documentId}/pages/${pageNumber}.jpg`),
      sha256: await sha256Hex(blob),
      size: blob.size,
    })),
    uploadXobject: vi.fn(async () => {
      throw new Error("答案卷不该直传 XObject");
    }),
    onDocumentsChanged: vi.fn(),
    // 每次回不同的 importId，用来证明"跨批累计的是服务端上一批回的那个值"。
    submitAnswerImportBatch: vi.fn(async (_documentId: string, _body: AnswerImportBatchRequest) => {
      batchIndex += 1;
      return batchResponse(
        `imp-${batchIndex}`,
        batchIndex === Math.ceil(pageCount / ANSWER_IMPORT_BATCH_SIZE) ? "complete" : "processing",
      );
    }),
    ...options.overrides,
  };

  return { deps, renderCalls };
}

function batchBodies(deps: AnswerImportPipelineDeps): AnswerImportBatchRequest[] {
  return vi.mocked(deps.submitAnswerImportBatch).mock.calls.map(([, body]) => body);
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe("旧系统取值（lib/client-answer-images.ts）", () => {
  it("常量就是旧值：1.45 / 0.88 / 80 页 / 60 MB / 每批 4 页", () => {
    expect(ANSWER_RENDER_SCALE).toBe(1.45);
    expect(ANSWER_JPEG_QUALITY).toBe(0.88);
    expect(ANSWER_MAX_PAGES).toBe(80);
    expect(ANSWER_MAX_BYTES).toBe(60 * 1024 * 1024);
    expect(ANSWER_IMPORT_BATCH_SIZE).toBe(4);
  });

  it("渲染用答案卷专属的 scale/quality（不是识题页的 1.65/0.9）", async () => {
    const { deps, renderCalls } = makeHarness({ pageCount: 2 });

    await runAnswerImportPipeline({ file: makeFile("2020答案卷.pdf"), targetDocumentId: TARGET_ID, deps });

    expect(renderCalls).toHaveLength(1);
    expect(renderCalls[0]!.scale).toBe(ANSWER_RENDER_SCALE);
    expect(renderCalls[0]!.quality).toBe(ANSWER_JPEG_QUALITY);
  });

  it("上限一：超过 60 MB 就地失败，旧文案一字不改，且不发任何请求", async () => {
    const { deps } = makeHarness();

    const result = await runAnswerImportPipeline({
      file: oversizedFile("2020答案卷.pdf", ANSWER_MAX_BYTES + 1),
      targetDocumentId: TARGET_ID,
      deps,
    });

    expect(result.status).toBe("failed");
    expect(result.error).toEqual({
      code: "answer_file_too_large",
      message: answerFileTooLargeMessage("2020答案卷.pdf"),
    });
    expect(result.error!.message).toBe("2020答案卷.pdf 超过 60 MB");
    expect(deps.hash).not.toHaveBeenCalled();
    expect(deps.createDocument).not.toHaveBeenCalled();
  });

  it("上限二：超过 80 页就地失败（开卷后判，不渲染任何一页）", async () => {
    const { deps } = makeHarness({
      overrides: { openPdf: vi.fn(async () => ({ numPages: 81, getPage: vi.fn(async () => fakePage()) })) },
    });

    const result = await runAnswerImportPipeline({ file: makeFile("2020答案卷.pdf"), targetDocumentId: TARGET_ID, deps });

    expect(result.error?.code).toBe("answer_pdf_too_many_pages");
    expect(result.error?.message).toBe(ANSWER_TOO_MANY_PAGES_MESSAGE);
    expect(deps.createDocument).not.toHaveBeenCalled();
    expect(deps.renderPages).not.toHaveBeenCalled();
  });

  it("恰好 80 页是允许的（边界含等号）", async () => {
    const { deps } = makeHarness({ pageCount: ANSWER_MAX_PAGES });

    const result = await runAnswerImportPipeline({ file: makeFile("2020答案卷.pdf"), targetDocumentId: TARGET_ID, deps });

    expect(result.status).toBe("completed");
    expect(result.uploadedPages).toBe(ANSWER_MAX_PAGES);
  });
});

describe("答案卷自成文档（复用同一套票据路径）", () => {
  it("注册 → 传原卷 → 确认 → 逐页确认；页图确认不带文字层/图片假设", async () => {
    const { deps } = makeHarness({ pageCount: 1 });

    const result = await runAnswerImportPipeline({ file: makeFile("2020答案卷.pdf"), targetDocumentId: TARGET_ID, deps });

    expect(deps.createDocument).toHaveBeenCalledWith({
      name: "2020答案卷.pdf",
      pageCount: 1,
      checksum: FILE_SHA,
      allowDuplicateName: false,
    });
    expect(deps.confirmUpload).toHaveBeenCalledWith(DOC_ID, {
      key: `documents/${DOC_ID}/original.pdf`,
    });
    expect(deps.confirmPageUpload).toHaveBeenCalledTimes(1);

    const [, body] = vi.mocked(deps.confirmPageUpload).mock.calls[0]!;
    expect(body).toEqual({
      key: `documents/${DOC_ID}/pages/1.jpg`,
      pageNumber: 1,
      contentType: "image/jpeg",
      width: PX_WIDTH,
      height: PX_HEIGHT,
      checksum: await sha256Hex(new Blob(["answer-page-1"], { type: "image/jpeg" })),
    });
    // 路径 A 的两个可选字段必须**缺席**（不是传 null）——答案卷不做双路解析。
    expect("textLayer" in body).toBe(false);
    expect("imageHypotheses" in body).toBe(false);
    expect(result.sourceDocumentId).toBe(DOC_ID);
  });

  it("答案卷去重命中时复用既有文档：不重传原卷与页图，但仍然提交匹配批次", async () => {
    const { deps } = makeHarness({
      pageCount: 4,
      overrides: {
        createDocument: vi.fn(async () => DEDUP_RESULT),
      },
    });

    const result = await runAnswerImportPipeline({ file: makeFile("2020答案卷.pdf"), targetDocumentId: TARGET_ID, deps });

    expect(result.status).toBe("completed");
    expect(deps.uploadOriginal).not.toHaveBeenCalled();
    expect(deps.confirmUpload).not.toHaveBeenCalled();
    expect(deps.renderPages).not.toHaveBeenCalled();
    expect(deps.submitAnswerImportBatch).toHaveBeenCalledTimes(1);
    expect(result.uploadedPages).toBe(0);
  });
});

describe("同名拦截（docs/rebuild/10f §二）", () => {
  function duplicateNameError(): Error {
    return Object.assign(new Error("该文档已上传"), {
      code: "duplicate_document_name",
      status: 409,
      extra: {
        existingDocumentId: "doc-old",
        existingName: "2020答案卷.pdf",
        existingStatus: "reviewing",
        existingCreatedAt: "2026-09-27T03:57:00+00:00",
        sameNameCount: 1,
      },
    });
  }

  it("同名命中 ⇒ duplicate_name（不是失败）：不传原卷与页图、不提交任何批次", async () => {
    const { deps } = makeHarness({
      pageCount: 4,
      overrides: { createDocument: vi.fn(async () => Promise.reject(duplicateNameError())) },
    });

    const result = await runAnswerImportPipeline({ file: makeFile("2020答案卷.pdf"), targetDocumentId: TARGET_ID, deps });

    expect(result.status).toBe("duplicate_name");
    expect(result.error).toBeNull();
    expect(result.sourceDocumentId).toBeNull();
    expect(result.duplicate?.existing.documentId).toBe("doc-old");
    expect(result.duplicate?.sameNameCount).toBe(1);
    expect(deps.uploadOriginal).not.toHaveBeenCalled();
    expect(deps.renderPages).not.toHaveBeenCalled();
    expect(deps.submitAnswerImportBatch).not.toHaveBeenCalled();
  });

  it("「仍然上传」：allowDuplicate 进注册请求体，之后照常上传与提交", async () => {
    const { deps } = makeHarness({ pageCount: 1 });

    const result = await runAnswerImportPipeline({
      file: makeFile("2020答案卷.pdf"),
      targetDocumentId: TARGET_ID,
      deps,
      allowDuplicate: true,
    });

    expect(result.status).toBe("completed");
    expect(vi.mocked(deps.createDocument).mock.calls[0]![0].allowDuplicateName).toBe(true);
    expect(deps.submitAnswerImportBatch).toHaveBeenCalledTimes(1);
  });
});

describe("分批提交", () => {
  it("9 页切 4/4/1，importId 跨批累计，只有最后一批 final: true", async () => {
    const { deps } = makeHarness({ pageCount: 9 });

    const result = await runAnswerImportPipeline({ file: makeFile("2020答案卷.pdf"), targetDocumentId: TARGET_ID, deps });

    expect(result.batchCount).toBe(3);
    expect(batchBodies(deps)).toEqual([
      {
        sourceDocumentId: DOC_ID,
        sourceName: "2020答案卷.pdf",
        final: false,
        pageNumbers: [1, 2, 3, 4],
        overwrite: false,
      },
      {
        sourceDocumentId: DOC_ID,
        sourceName: "2020答案卷.pdf",
        final: false,
        pageNumbers: [5, 6, 7, 8],
        overwrite: false,
        importId: "imp-1",
      },
      {
        sourceDocumentId: DOC_ID,
        sourceName: "2020答案卷.pdf",
        final: true,
        pageNumbers: [9],
        overwrite: false,
        importId: "imp-2",
      },
    ]);
    // 批次打在**目标卷**上，不是答案卷自己。
    expect(vi.mocked(deps.submitAnswerImportBatch).mock.calls.map(([id]) => id)).toEqual([
      TARGET_ID,
      TARGET_ID,
      TARGET_ID,
    ]);

    expect(result.importId).toBe("imp-3");
    expect(result.stats).toEqual({
      importId: "imp-3",
      status: "complete",
      matchCount: 0,
      lowConfidenceNumbers: [],
      unknownNumbers: [],
      missingNumbers: [],
    });
  });

  it("四类分区统计来自最后一批的响应", async () => {
    const last: AnswerImportOut = {
      importId: "imp-1",
      status: "complete",
      matches: [
        {
          sectionId: "s1",
          number: "3",
          questionId: "q1",
          confidence: 0.9,
          answerText: "B",
          analysisText: "",
        },
      ],
      lowConfidenceNumbers: ["7"],
      unknownNumbers: ["12"],
      missingNumbers: ["1"],
    };
    const { deps } = makeHarness({
      pageCount: 2,
      overrides: { submitAnswerImportBatch: vi.fn(async () => last) },
    });

    const result = await runAnswerImportPipeline({ file: makeFile("2020答案卷.pdf"), targetDocumentId: TARGET_ID, deps });

    expect(result.stats).toEqual({
      importId: "imp-1",
      status: "complete",
      matchCount: 1,
      lowConfidenceNumbers: ["7"],
      unknownNumbers: ["12"],
      missingNumbers: ["1"],
    });
  });

  it("overwrite 显式透传（默认 false 只填空）", async () => {
    const { deps } = makeHarness({ pageCount: 1 });

    await runAnswerImportPipeline({
      file: makeFile("2020答案卷.pdf"),
      targetDocumentId: TARGET_ID,
      deps,
      overwrite: true,
    });

    expect(batchBodies(deps)[0]!.overwrite).toBe(true);
  });

  it("绝不入队、绝不查模型配置——答案卷不是识题目标", async () => {
    const { deps } = makeHarness({ pageCount: 5 });

    await runAnswerImportPipeline({ file: makeFile("2020答案卷.pdf"), targetDocumentId: TARGET_ID, deps });

    expect(deps.queueDocument).not.toHaveBeenCalled();
    expect(deps.fetchModelProfiles).not.toHaveBeenCalled();
  });
});

describe("永不 reject + importId 抢救", () => {
  it("批次请求失败时收敛成 failed，并从 RFC7807 的 extra 里带出 importId 供重试", async () => {
    const failure = Object.assign(new Error("答案匹配失败"), {
      code: "answer_import_failed",
      status: 500,
      extra: { importId: "imp-7" },
    });
    const { deps } = makeHarness({
      pageCount: 1,
      overrides: { submitAnswerImportBatch: vi.fn(async () => Promise.reject(failure)) },
    });

    const result = await runAnswerImportPipeline({ file: makeFile("2020答案卷.pdf"), targetDocumentId: TARGET_ID, deps });

    expect(result.status).toBe("failed");
    expect(result.error).toEqual({ code: "answer_import_failed", message: "答案匹配失败" });
    expect(result.importId).toBe("imp-7");
  });

  it("损坏的答案卷 PDF 收敛成 invalid_pdf", async () => {
    const { deps } = makeHarness({
      overrides: {
        openPdf: vi.fn(async () => {
          throw new Error("Invalid PDF structure");
        }),
      },
    });

    const result = await runAnswerImportPipeline({ file: makeFile("2020答案卷.pdf"), targetDocumentId: TARGET_ID, deps });

    expect(result.status).toBe("failed");
    expect(result.error?.code).toBe("invalid_pdf");
    expect(deps.createDocument).not.toHaveBeenCalled();
  });
});

describe("chunkPageNumbers", () => {
  it("按 4 页切，最后一组可以不足 4", () => {
    expect(chunkPageNumbers([1, 2, 3, 4, 5, 6, 7, 8, 9])).toEqual([
      [1, 2, 3, 4],
      [5, 6, 7, 8],
      [9],
    ]);
  });

  it("恰好整除时不产生空批次", () => {
    expect(chunkPageNumbers([1, 2, 3, 4])).toEqual([[1, 2, 3, 4]]);
  });

  it("空输入返回空数组——不要发一次 0 页的 batch 请求", () => {
    expect(chunkPageNumbers([])).toEqual([]);
  });
});
