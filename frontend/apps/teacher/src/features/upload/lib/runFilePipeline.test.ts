/**
 * 单文件上传流水线的契约测试——docs/plan/10 §2.3、§2.7。
 *
 * 全部接缝都是注入的（`FilePipelineDeps`），所以这些用例**不需要浏览器、不需要 jsdom、
 * 不需要真 pdfjs**：`renderPages` 给一个"逐页调 `onPage`"的假实现，`buildPageArtifacts`
 * 给一个按页号返回固定产物的假实现，其余是 spy。真实 IO（pdfjs 开卷、`apiFetchJson` 打
 * `/pages`、MinIO 直传）在 `pipelineIo.test.ts` 里单独测。
 *
 * 这里钉死三件最容易写错的事：
 *
 * 1. **页图确认请求带的是像素尺寸，不是 pt**（T11 review 点名的陷阱）——`PageArtifacts`
 *    的 `width/height` 是 `page.view` 的 pt，`RenderedPage` 的才是解码像素；用例刻意让两者
 *    不同（600×800 pt vs 990×1320 px），并断言**整个请求体逐字段相等**。
 * 2. **去重命中的分流**——真终态（状态非 `uploading`）立即短路，不请求原卷票据、不上传、不确认、
 *    不渲染、不入队；但复用一份**上次停在 `waiting_model`** 的文档（`dedup: true` 且状态仍是
 *    `uploading`）时**续跑**，走到模型检查与入队（docs/rebuild/10 §1.5）。
 * 3. **`page_content_locked` 收敛成专属标记**，并带上规格里那句文案与页码。
 * 4. **导入查重（docs/rebuild/10f）**：同名在注册处拦下、一个字节都不传；同内容在入队处拦下、
 *    `documentId` 留着这次上传的；`allowDuplicate` 同时进注册与入队两个请求体；都不算失败。
 *
 * 另外把"批量里一份坏文件不会中止整批"也放在这里（用真流水线跑 `runUploadBatch`），因为
 * 它要的就是本文件这份假 deps。
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

import type {
  ConfirmOriginalUploadResult,
  DocumentCreateResult,
  ModelProfile,
  ModelProfileList,
  QueueDocumentResult,
  UploadTicket,
} from "@jianti/api-client";

import type { PageArtifacts, XobjectArtifact } from "../hooks/buildPageArtifacts";
import type { TextParseResult } from "../hooks/buildTextParseResult";
import type { RenderedPage, RenderPdfOptions } from "../hooks/usePdfPageRenderer";
import { runUploadBatch } from "../hooks/useUploadOrchestration";
import { sha256Hex } from "./checksum";
import {
  pageContentLockedMessage,
  runFilePipeline,
  type FilePipelineDeps,
  type PipelinePdfPage,
} from "./runFilePipeline";

const DOC_ID = "11111111-1111-1111-1111-111111111111";
/** 整卷校验和与每页 blob 的校验和必须是两个不同的值——确认页图传的该是后者。 */
const FILE_SHA = "f".repeat(64);

/** pt 页面尺寸（`page.view`）——**不该**出现在确认页图请求里。 */
const PT_WIDTH = 600;
const PT_HEIGHT = 800;
/** 解码像素尺寸（`getViewport({scale:1.65})` 取整）——**才该**出现在确认页图请求里。 */
const PX_WIDTH = 990;
const PX_HEIGHT = 1320;

const PAGE_BYTES = "page-jpeg-bytes";

/**
 * 固定响应都先声明成**带名字的常量**，再交给 `vi.fn(async () => CONST)`——直接内联对象字面量
 * 时 `vi.fn` 的泛型推断会把 `status`/`source`/`provider` 这类字面量拓宽成 `string`，
 * 反过来就不满足 `FilePipelineDeps` 的联合字面量类型了。
 */
const CREATE_RESULT: DocumentCreateResult = { documentId: DOC_ID, dedup: false, status: "uploading" };
/** 真终态复用：既有文档已经导完（`complete` / `extracting` / `reviewing`）——短路成 `deduped`。 */
const DEDUP_RESULT: DocumentCreateResult = { documentId: DOC_ID, dedup: true, status: "complete" };
/**
 * 复用一份**上次停在 `waiting_model`** 的文档：后端去重命中了它（状态非 `failed`），但它的状态
 * 仍是 `uploading`——必须续跑，不能短路（docs/rebuild/10 §1.5）。
 */
const DEDUP_RESUME_RESULT: DocumentCreateResult = {
  documentId: DOC_ID,
  dedup: true,
  status: "uploading",
};
const CONFIRM_RESULT: ConfirmOriginalUploadResult = { documentId: DOC_ID, status: "uploading" };
const QUEUE_RESULT: QueueDocumentResult = { documentId: DOC_ID, queued: true };
const TEXT_PARSE_RESULT: TextParseResult = { source: "text", sections: [], questions: [], diagnostics: [], materials: [], looseImages: [] };

function ticket(key: string): UploadTicket {
  return { url: "https://minio.test/bucket", fields: { key }, key, maxBytes: 1024, method: "POST" };
}

function makeFile(name: string): File {
  return new File([`%PDF-1.7 ${name}`], name, { type: "application/pdf" });
}

function fakePage(): PipelinePdfPage {
  return {
    view: [0, 0, PT_WIDTH, PT_HEIGHT],
    getTextContent: async () => ({ items: [] }),
    getOperatorList: async () => ({ fnArray: [], argsArray: [] }),
    objs: { get: () => undefined },
    getViewport: ({ scale }) => ({ width: PT_WIDTH * scale, height: PT_HEIGHT * scale }),
    render: () => ({ promise: Promise.resolve() }),
  };
}

function defaultArtifacts(pageNumber: number): PageArtifacts {
  const text = `第 ${pageNumber} 页的阅读顺序纯文本`;
  return {
    pageNumber,
    width: PT_WIDTH,
    height: PT_HEIGHT,
    textLayer: { text },
    imageHypotheses: { hints: [`第 ${pageNumber} 页：2 张图片可能是同一组选项 A-B`] },
    images: [],
    lines: [],
    text,
  };
}

function encodedXobject(sha: string): XobjectArtifact {
  return {
    imageId: `img-${sha}`,
    pageNumber: 1,
    box: { x: 10, y: 20, width: 30, height: 40 },
    nativeWidth: 200,
    nativeHeight: 100,
    encoded: {
      blob: new Blob([sha], { type: "image/png" }),
      sha256: sha,
      size: 3,
      contentType: "image/png",
      extension: "png",
    },
  };
}

/** 只有几何、没有位图的那一类（`page.objs` 里没解析出来，或编码失败）。 */
function degradedXobject(): XobjectArtifact {
  return {
    imageId: "img-degraded",
    pageNumber: 1,
    box: { x: 50, y: 60, width: 10, height: 10 },
    nativeWidth: null,
    nativeHeight: null,
    encoded: null,
  };
}

interface Harness {
  deps: FilePipelineDeps;
  renderedPages: RenderedPage[];
  renderCalls: RenderPdfOptions[];
}

interface HarnessOptions {
  pageCount?: number;
  artifactsByPage?: Map<number, PageArtifacts>;
  overrides?: Partial<FilePipelineDeps>;
}

function makeHarness(options: HarnessOptions = {}): Harness {
  const pageCount = options.pageCount ?? 1;
  const renderedPages: RenderedPage[] = Array.from({ length: pageCount }, (_, index) => ({
    pageNumber: index + 1,
    blob: new Blob([`${PAGE_BYTES}-${index + 1}`], { type: "image/jpeg" }),
    width: PX_WIDTH,
    height: PX_HEIGHT,
  }));
  const renderCalls: RenderPdfOptions[] = [];
  const artifactsByPage = options.artifactsByPage ?? new Map<number, PageArtifacts>();

  const deps: FilePipelineDeps = {
    hash: vi.fn(async () => FILE_SHA),
    openPdf: vi.fn(async () => ({
      numPages: pageCount,
      getPage: vi.fn(async () => fakePage()),
    })),
    renderPages: vi.fn(async (renderOptions: RenderPdfOptions) => {
      renderCalls.push(renderOptions);
      for (const page of renderedPages) await renderOptions.onPage(page);
    }),
    buildPageArtifacts: vi.fn(async ({ pageNumber }: { pageNumber: number }) => {
      return artifactsByPage.get(pageNumber) ?? defaultArtifacts(pageNumber);
    }),
    buildTextParseResult: vi.fn(() => TEXT_PARSE_RESULT),
    createDocument: vi.fn(async () => CREATE_RESULT),
    confirmUpload: vi.fn(async () => CONFIRM_RESULT),
    confirmPageUpload: vi.fn(async (_documentId: string, body: { pageNumber: number }) => ({
      id: `page-${body.pageNumber}`,
      pageNumber: body.pageNumber,
      storageKey: `documents/${DOC_ID}/pages/${body.pageNumber}.jpg`,
      width: PX_WIDTH,
      height: PX_HEIGHT,
    })),
    queueDocument: vi.fn(async () => QUEUE_RESULT),
    fetchModelProfiles: vi.fn(async () => ENABLED_PROFILE_LIST),
    uploadOriginal: vi.fn(async () => ticket(`documents/${DOC_ID}/original.pdf`)),
    uploadPage: vi.fn(async (documentId: string, pageNumber: number, blob: Blob) => ({
      ticket: ticket(`documents/${documentId}/pages/${pageNumber}.jpg`),
      sha256: await sha256Hex(blob),
      size: blob.size,
    })),
    uploadXobject: vi.fn(async () => undefined),
    onDocumentsChanged: vi.fn(),
    ...options.overrides,
  };

  return { deps, renderedPages, renderCalls };
}

/** `ModelProfileOut` 的最小可用实例——`fetchModelProfiles` 的开关只看 `enabled`。 */
function enabledProfile(): ModelProfile {
  return {
    apiKeyMask: null,
    baseUrl: "https://api.test",
    cachedInputPricePerMillion: null,
    cachedOutputPricePerMillion: null,
    canManage: true,
    createdAt: "2026-01-01T00:00:00Z",
    createdBy: null,
    displayName: "测试模型",
    enabled: true,
    isDefault: false,
    id: "profile-1",
    inputPricePerMillion: null,
    isMultimodal: true,
    lastTestMessage: null,
    lastTestStatus: null,
    lastTestedAt: null,
    model: "test-model",
    outputPricePerMillion: null,
    presetId: null,
    provider: "openai-chat-completions",
    scope: "tenant",
    timeoutMs: 60000,
    updatedAt: "2026-01-01T00:00:00Z",
  };
}

const ENABLED_PROFILE_LIST: ModelProfileList = {
  items: [enabledProfile()],
  defaultProfileId: "profile-1",
};
const DISABLED_PROFILE_LIST: ModelProfileList = {
  items: [{ ...enabledProfile(), enabled: false }],
  defaultProfileId: "profile-1",
};
const NO_PROFILE_LIST: ModelProfileList = { items: [], defaultProfileId: null };

beforeEach(() => {
  vi.clearAllMocks();
});

describe("成功路径", () => {
  it("注册 → 传原卷 → 逐页渲染上传确认 → 查模型 → 入队，全程零 reject", async () => {
    const { deps } = makeHarness({ pageCount: 1 });

    const result = await runFilePipeline({ file: makeFile("2020数学试卷.pdf"), deps });

    expect(result.status).toBe("completed");
    expect(result.documentId).toBe(DOC_ID);
    expect(result.pageCount).toBe(1);
    expect(result.uploadedPages).toBe(1);
    expect(result.error).toBeNull();

    // 注册体：文件名 / 页数 / 整卷 checksum / 同名查重照常（10f），且未传元数据时不出现那些可选键。
    expect(deps.createDocument).toHaveBeenCalledWith({
      name: "2020数学试卷.pdf",
      pageCount: 1,
      checksum: FILE_SHA,
      allowDuplicateName: false,
    });
    expect(deps.confirmUpload).toHaveBeenCalledWith(DOC_ID, {
      key: `documents/${DOC_ID}/original.pdf`,
    });
  });

  it("确认页图带**像素**尺寸 + 这一页 blob 自己的 sha256 + T11 的文字层/图片假设", async () => {
    const artifacts = defaultArtifacts(1);
    const { deps, renderedPages } = makeHarness({
      pageCount: 1,
      artifactsByPage: new Map([[1, artifacts]]),
    });
    const pageBlob = renderedPages[0]!.blob;
    const pageSha = await sha256Hex(pageBlob);

    await runFilePipeline({ file: makeFile("2020数学试卷.pdf"), deps });

    // 逐字段相等——不是 toMatchObject：少传/多传一个键都该红。
    expect(deps.confirmPageUpload).toHaveBeenCalledWith(DOC_ID, {
      key: `documents/${DOC_ID}/pages/1.jpg`,
      pageNumber: 1,
      contentType: "image/jpeg",
      width: PX_WIDTH,
      height: PX_HEIGHT,
      checksum: pageSha,
      textLayer: artifacts.textLayer,
      imageHypotheses: artifacts.imageHypotheses,
    });

    const [, body] = vi.mocked(deps.confirmPageUpload).mock.calls[0]!;
    // 陷阱复核：pt 尺寸（`page.view`）绝不能出现在这里，否则后端 Pillow 断言必炸。
    expect(body.width).not.toBe(artifacts.width);
    expect(body.height).not.toBe(artifacts.height);
    // 传的是页 blob 的 sha，不是整卷的 sha。
    expect(body.checksum).not.toBe(FILE_SHA);
  });

  it("入队带文档级 textParseResult；有 profileId 时一并带上", async () => {
    const { deps } = makeHarness({ pageCount: 1 });

    await runFilePipeline({
      file: makeFile("2020数学试卷.pdf"),
      deps,
      profileId: "profile-1",
      metadata: { subject: "数学", grade: "高一", sourceYear: 2020 },
    });

    expect(deps.createDocument).toHaveBeenCalledWith({
      name: "2020数学试卷.pdf",
      pageCount: 1,
      checksum: FILE_SHA,
      allowDuplicateName: false,
      subject: "数学",
      grade: "高一",
      sourceYear: 2020,
    });
    expect(deps.queueDocument).toHaveBeenCalledWith(DOC_ID, {
      allowDuplicateContent: false,
      textParseResult: { source: "text", sections: [], questions: [], diagnostics: [], materials: [], looseImages: [] },
      profileId: "profile-1",
    });
    // 注册一次、入队一次——列表要在两个时点都失效。
    expect(deps.onDocumentsChanged).toHaveBeenCalledTimes(2);
  });

  it("渲染用 T11 的缺省参数（不覆盖 scale/quality，即 1.65 / 0.9）", async () => {
    const { deps, renderCalls } = makeHarness({ pageCount: 1 });

    await runFilePipeline({ file: makeFile("2020数学试卷.pdf"), deps });

    expect(renderCalls).toHaveLength(1);
    expect(renderCalls[0]!.scale).toBeUndefined();
    expect(renderCalls[0]!.quality).toBeUndefined();
  });

  it("逐页严格串行：第 N 页确认完了才请求第 N+1 页", async () => {
    const order: string[] = [];
    const { deps } = makeHarness({ pageCount: 2 });
    vi.mocked(deps.confirmPageUpload).mockImplementation(async (_id, body) => {
      order.push(`confirm-${body.pageNumber}`);
      return {
        id: `page-${body.pageNumber}`,
        pageNumber: body.pageNumber,
        storageKey: "k",
        width: PX_WIDTH,
        height: PX_HEIGHT,
      };
    });
    vi.mocked(deps.uploadPage).mockImplementation(async (_id, pageNumber, blob) => {
      order.push(`upload-${pageNumber}`);
      return {
        ticket: ticket(`documents/${DOC_ID}/pages/${pageNumber}.jpg`),
        sha256: await sha256Hex(blob),
        size: blob.size,
      };
    });

    await runFilePipeline({ file: makeFile("2020数学试卷.pdf"), deps });

    expect(order).toEqual(["upload-1", "confirm-1", "upload-2", "confirm-2"]);
  });
});

describe("XObject 健康计数", () => {
  it("区分编码成功与降级（只有几何），并只直传有字节的那些", async () => {
    const sha = "a".repeat(64);
    const { deps } = makeHarness({
      pageCount: 1,
      artifactsByPage: new Map([
        [1, { ...defaultArtifacts(1), images: [encodedXobject(sha), degradedXobject()] }],
      ]),
    });

    const result = await runFilePipeline({ file: makeFile("2020数学试卷.pdf"), deps });

    expect(result.xobjects).toEqual({ encoded: 1, degraded: 1 });
    expect(deps.uploadXobject).toHaveBeenCalledTimes(1);
    expect(deps.uploadXobject).toHaveBeenCalledWith(DOC_ID, {
      sha256: sha,
      contentType: "image/png",
      size: 3,
      blob: expect.any(Blob),
    });
  });

  it("跨页累计", async () => {
    const { deps } = makeHarness({
      pageCount: 2,
      artifactsByPage: new Map([
        [1, { ...defaultArtifacts(1), images: [encodedXobject("a".repeat(64))] }],
        [2, { ...defaultArtifacts(2), images: [degradedXobject(), degradedXobject()] }],
      ]),
    });

    const result = await runFilePipeline({ file: makeFile("2020数学试卷.pdf"), deps });

    expect(result.xobjects).toEqual({ encoded: 1, degraded: 2 });
  });
});

describe("去重命中（dedup）", () => {
  it("已导入的既有文档（status 非 uploading）⇒ 终态 deduped：不请求票据、不上传、不确认、不渲染、不入队", async () => {
    const { deps } = makeHarness({
      overrides: { createDocument: vi.fn(async () => DEDUP_RESULT) },
    });

    const result = await runFilePipeline({ file: makeFile("2020数学试卷.pdf"), deps });

    expect(result.status).toBe("deduped");
    expect(result.documentId).toBe(DOC_ID);
    expect(result.uploadedPages).toBe(0);
    expect(result.error).toBeNull();

    expect(deps.uploadOriginal).not.toHaveBeenCalled();
    expect(deps.confirmUpload).not.toHaveBeenCalled();
    expect(deps.renderPages).not.toHaveBeenCalled();
    expect(deps.confirmPageUpload).not.toHaveBeenCalled();
    expect(deps.fetchModelProfiles).not.toHaveBeenCalled();
    expect(deps.queueDocument).not.toHaveBeenCalled();
    // 列表仍要失效一次——后端可能刚建了行，也可能复用了既有行。
    expect(deps.onDocumentsChanged).toHaveBeenCalledTimes(1);
  });

  it("复用上次停在 waiting_model 的文档（dedup 且 status=uploading）⇒ 续跑到模型检查与入队，不短路", async () => {
    const { deps, renderedPages } = makeHarness({
      pageCount: 1,
      overrides: { createDocument: vi.fn(async () => DEDUP_RESUME_RESULT) },
    });
    // 续跑时同一页重新渲染出的字节与上次一致——页图 checksum 因此不变。
    const pageSha = await sha256Hex(renderedPages[0]!.blob);

    const result = await runFilePipeline({ file: makeFile("2020数学试卷.pdf"), deps });

    expect(result.status).toBe("completed");
    expect(result.documentId).toBe(DOC_ID);
    expect(result.uploadedPages).toBe(1);

    // 原卷确认（同一 key，幂等）确实重走了一遍。
    expect(deps.uploadOriginal).toHaveBeenCalledTimes(1);
    expect(deps.confirmUpload).toHaveBeenCalledWith(DOC_ID, {
      key: `documents/${DOC_ID}/original.pdf`,
    });

    // 逐页确认请求带的是这一页 blob 自己的 sha256；它与上次相同 ⇒ 后端
    // `decide_page_overwrite` 判 NOOP（原样返回既有页面、零写入），重试因此安全。
    expect(deps.confirmPageUpload).toHaveBeenCalledTimes(1);
    const [, pageBody] = vi.mocked(deps.confirmPageUpload).mock.calls[0]!;
    expect(pageBody.checksum).toBe(pageSha);
    expect(pageBody.checksum).not.toBe(FILE_SHA);

    // 短路版本会漏掉的两步——续跑必须走到。
    expect(deps.fetchModelProfiles).toHaveBeenCalledTimes(1);
    expect(deps.queueDocument).toHaveBeenCalledWith(DOC_ID, {
      allowDuplicateContent: false,
      textParseResult: { source: "text", sections: [], questions: [], diagnostics: [], materials: [], looseImages: [] },
    });
  });

  it("复用 waiting_model 的文档但此刻仍没有已启用模型 ⇒ 再次 waiting_model（带 documentId），不入队", async () => {
    const { deps } = makeHarness({
      overrides: {
        createDocument: vi.fn(async () => DEDUP_RESUME_RESULT),
        fetchModelProfiles: vi.fn(async () => NO_PROFILE_LIST),
      },
    });

    const result = await runFilePipeline({ file: makeFile("2020数学试卷.pdf"), deps });

    expect(result.status).toBe("waiting_model");
    // UI 得凭这个 handle 去找那份暂停的文档。
    expect(result.documentId).toBe(DOC_ID);
    expect(result.uploadedPages).toBe(1);
    expect(deps.fetchModelProfiles).toHaveBeenCalledTimes(1);
    expect(deps.queueDocument).not.toHaveBeenCalled();
  });
});

// ── 导入查重（docs/rebuild/10f §一~§三） ─────────────────────

const EXISTING_ID = "99999999-9999-9999-9999-999999999999";

/** 注册时的 409：同名、非 failed 的文档已存在（后端不建行）。extra 是 camelCase。 */
function duplicateNameError(): Error {
  return Object.assign(new Error("该文档已上传"), {
    code: "duplicate_document_name",
    status: 409,
    extra: {
      existingDocumentId: EXISTING_ID,
      existingName: "2021答案.pdf",
      existingStatus: "complete",
      existingCreatedAt: "2026-09-27T03:57:00+00:00",
      sameNameCount: 3,
    },
  });
}

/** 第一次入队时的 409：逐页文字与一份已入队的文档一致（文档保持 uploading）。 */
function duplicateContentError(): Error {
  return Object.assign(new Error("内容与已有文档相同"), {
    code: "duplicate_document_content",
    status: 409,
    extra: {
      existingDocumentId: EXISTING_ID,
      existingName: "2021答案.pdf",
      existingStatus: "complete",
      existingCreatedAt: "2026-09-27T02:49:00",
      matchedPages: 20,
      comparedPages: 20,
    },
  });
}

describe("导入查重（10f）", () => {
  it("同名命中 ⇒ duplicate_name（不是失败）：注册之后什么都不传、不入队，也不失效列表", async () => {
    const { deps } = makeHarness({
      overrides: { createDocument: vi.fn(async () => Promise.reject(duplicateNameError())) },
    });

    const result = await runFilePipeline({ file: makeFile("2021答案.pdf"), deps });

    expect(result.status).toBe("duplicate_name");
    expect(result.error).toBeNull();
    // 后端没建行——没有 documentId 可给。
    expect(result.documentId).toBeNull();
    expect(result.uploadedPages).toBe(0);
    expect(result.duplicate).toEqual({
      kind: "name",
      existing: {
        documentId: EXISTING_ID,
        name: "2021答案.pdf",
        status: "complete",
        createdAt: "2026-09-27T03:57:00+00:00",
      },
      sameNameCount: 3,
    });

    expect(deps.createDocument).toHaveBeenCalledTimes(1);
    expect(deps.uploadOriginal).not.toHaveBeenCalled();
    expect(deps.confirmUpload).not.toHaveBeenCalled();
    expect(deps.renderPages).not.toHaveBeenCalled();
    expect(deps.uploadPage).not.toHaveBeenCalled();
    expect(deps.confirmPageUpload).not.toHaveBeenCalled();
    expect(deps.fetchModelProfiles).not.toHaveBeenCalled();
    expect(deps.queueDocument).not.toHaveBeenCalled();
    expect(deps.onDocumentsChanged).not.toHaveBeenCalled();
  });

  it("allowDuplicate: true 同时转发给注册（allowDuplicateName）与入队（allowDuplicateContent）", async () => {
    const { deps } = makeHarness({ pageCount: 1 });

    const result = await runFilePipeline({
      file: makeFile("2021答案.pdf"),
      deps,
      allowDuplicate: true,
    });

    expect(result.status).toBe("completed");
    const [createBody] = vi.mocked(deps.createDocument).mock.calls[0]!;
    expect(createBody.allowDuplicateName).toBe(true);
    const [, queueBody] = vi.mocked(deps.queueDocument).mock.calls[0]!;
    expect(queueBody.allowDuplicateContent).toBe(true);
  });

  it("不传 allowDuplicate 时两处都显式是 false", async () => {
    const { deps } = makeHarness({ pageCount: 1 });

    await runFilePipeline({ file: makeFile("2021答案.pdf"), deps });

    expect(vi.mocked(deps.createDocument).mock.calls[0]![0].allowDuplicateName).toBe(false);
    expect(vi.mocked(deps.queueDocument).mock.calls[0]![1].allowDuplicateContent).toBe(false);
  });

  it("同内容命中 ⇒ duplicate_content：documentId 是这次上传的那份，原卷与页图已传完，不算失败", async () => {
    const { deps } = makeHarness({
      pageCount: 2,
      overrides: { queueDocument: vi.fn(async () => Promise.reject(duplicateContentError())) },
    });

    const result = await runFilePipeline({ file: makeFile("2021答案 (1).pdf"), deps });

    expect(result.status).toBe("duplicate_content");
    expect(result.error).toBeNull();
    expect(result.documentId).toBe(DOC_ID);
    expect(result.uploadedPages).toBe(2);
    expect(result.duplicate).toEqual({
      kind: "content",
      existing: {
        documentId: EXISTING_ID,
        name: "2021答案.pdf",
        status: "complete",
        createdAt: "2026-09-27T02:49:00",
      },
      matchedPages: 20,
      comparedPages: 20,
    });
    expect(deps.queueDocument).toHaveBeenCalledTimes(1);
    // 只有注册那一次失效——入队没成功，列表里这份文档的状态没变。
    expect(deps.onDocumentsChanged).toHaveBeenCalledTimes(1);
  });

  it("「仍然识别」：checksum 命中这次上传自己（仍是 uploading）⇒ 续跑到入队，带 allowDuplicateContent: true", async () => {
    const { deps } = makeHarness({
      pageCount: 1,
      overrides: { createDocument: vi.fn(async () => DEDUP_RESUME_RESULT) },
    });

    const result = await runFilePipeline({
      file: makeFile("2021答案 (1).pdf"),
      deps,
      allowDuplicate: true,
    });

    expect(result.status).toBe("completed");
    expect(result.documentId).toBe(DOC_ID);
    expect(deps.queueDocument).toHaveBeenCalledWith(DOC_ID, {
      allowDuplicateContent: true,
      textParseResult: TEXT_PARSE_RESULT,
    });
  });

  it("码不对就不是查重：注册时的 duplicate_document_content、入队时的 duplicate_document_name 都按普通失败收敛", async () => {
    const atRegister = makeHarness({
      overrides: { createDocument: vi.fn(async () => Promise.reject(duplicateContentError())) },
    });
    const registered = await runFilePipeline({ file: makeFile("a.pdf"), deps: atRegister.deps });
    expect(registered.status).toBe("failed");
    expect(registered.error?.code).toBe("duplicate_document_content");
    expect(registered.duplicate).toBeNull();

    const atQueue = makeHarness({
      overrides: { queueDocument: vi.fn(async () => Promise.reject(duplicateNameError())) },
    });
    const queued = await runFilePipeline({ file: makeFile("b.pdf"), deps: atQueue.deps });
    expect(queued.status).toBe("failed");
    expect(queued.error?.code).toBe("duplicate_document_name");
  });

  it("同批一份同名、一份正常：正常那份照常走完，整批 promise 不 reject", async () => {
    const { deps } = makeHarness({
      pageCount: 1,
      overrides: {
        createDocument: vi.fn(async (body: { name: string }) => {
          if (body.name === "2021答案.pdf") throw duplicateNameError();
          return CREATE_RESULT;
        }),
      },
    });

    const batch = runUploadBatch({
      files: ["2021答案.pdf", "2022数学试卷.pdf"].map(makeFile),
      concurrency: 2,
      runFile: (file) => runFilePipeline({ file, deps }),
    });
    const results = await batch.promise;

    expect(results.map((r) => r.status)).toEqual(["duplicate_name", "completed"]);
    expect(results[1]!.documentId).toBe(DOC_ID);
    // 只有正常那份上传、入队了。
    expect(deps.uploadOriginal).toHaveBeenCalledTimes(1);
    expect(deps.queueDocument).toHaveBeenCalledTimes(1);
  });
});

describe("page_content_locked（409）", () => {
  it("收敛成专属标记，带规格文案与页码，不是普通失败", async () => {
    const locked = Object.assign(new Error("第 1 页已有识别结果"), {
      code: "page_content_locked",
      status: 409,
    });
    const { deps } = makeHarness({
      pageCount: 1,
      overrides: { confirmPageUpload: vi.fn(async () => Promise.reject(locked)) },
    });

    const result = await runFilePipeline({ file: makeFile("2020数学试卷.pdf"), deps });

    expect(result.status).toBe("page_locked");
    expect(result.error).toEqual({
      code: "page_content_locked",
      message: pageContentLockedMessage(1),
      pageNumber: 1,
    });
    // 文案是规格级常量，不是服务端 detail 的透传。
    expect(result.error!.message).toContain("请新建试卷重新上传");
    expect(deps.queueDocument).not.toHaveBeenCalled();
  });
});

describe("waiting_model（没有已启用的模型配置）", () => {
  it("停在 waiting_model，不入队——这是合法静止态不是失败", async () => {
    const { deps } = makeHarness({
      pageCount: 1,
      overrides: { fetchModelProfiles: vi.fn(async () => DISABLED_PROFILE_LIST) },
    });

    const result = await runFilePipeline({ file: makeFile("2020数学试卷.pdf"), deps });

    expect(result.status).toBe("waiting_model");
    expect(result.error).toBeNull();
    // 原卷与页图都已落盘——这才是"配好模型后重试不重传"的前提。
    expect(result.uploadedPages).toBe(1);
    // 暂停态必须带回 documentId，UI 才有 handle 去找这份文档并续跑（findings fix round 1）。
    expect(result.documentId).toBe(DOC_ID);
    expect(deps.queueDocument).not.toHaveBeenCalled();
  });

  it("一个配置都没有也是 waiting_model", async () => {
    const { deps } = makeHarness({
      overrides: { fetchModelProfiles: vi.fn(async () => NO_PROFILE_LIST) },
    });

    const result = await runFilePipeline({ file: makeFile("2020数学试卷.pdf"), deps });

    expect(result.status).toBe("waiting_model");
    expect(deps.queueDocument).not.toHaveBeenCalled();
  });
});

describe("永不 reject", () => {
  it("损坏的 PDF 就地收敛成 failed（invalid_pdf），不抛、不注册文档", async () => {
    const { deps } = makeHarness({
      overrides: {
        openPdf: vi.fn(async () => {
          throw new Error("Invalid PDF structure");
        }),
      },
    });

    const result = await runFilePipeline({ file: makeFile("坏文件.pdf"), deps });

    expect(result.status).toBe("failed");
    expect(result.error).toEqual({ code: "invalid_pdf", message: "Invalid PDF structure" });
    expect(result.documentId).toBeNull();
    expect(deps.createDocument).not.toHaveBeenCalled();
  });

  it("渲染阶段抛异常也收敛成 failed", async () => {
    const { deps } = makeHarness({
      overrides: {
        renderPages: vi.fn(async () => {
          throw new Error("canvas 2d 上下文不可用");
        }),
      },
    });

    const result = await runFilePipeline({ file: makeFile("2020数学试卷.pdf"), deps });

    expect(result.status).toBe("failed");
    expect(result.error?.code).toBe("pipeline_error");
    expect(result.error?.message).toBe("canvas 2d 上下文不可用");
  });

  it("批量里一份坏文件不中止整批（回传三个标记结果，promise 不 reject）", async () => {
    const { deps } = makeHarness({
      pageCount: 1,
      overrides: {
        openPdf: vi.fn(async (bytes: ArrayBuffer) => {
          // 用字节内容当"是不是合法 PDF"的判据——测试不需要真解析。
          const text = new TextDecoder().decode(bytes);
          if (text.includes("坏文件")) throw new Error("Invalid PDF structure");
          return { numPages: 1, getPage: vi.fn(async () => fakePage()) };
        }),
      },
    });

    const files = ["2020数学试卷.pdf", "坏文件.pdf", "2021数学试卷.pdf"].map(makeFile);
    const batch = runUploadBatch({
      files,
      concurrency: 3,
      runFile: (file) => runFilePipeline({ file, deps }),
    });

    // 只要有一次 rejection，controller 会把整个 promise reject 掉——这里必须 resolve。
    const results = await batch.promise;

    expect(results).toHaveLength(3);
    expect(results.map((r) => r.status)).toEqual(["completed", "failed", "completed"]);
    expect(results[1]!.error?.code).toBe("invalid_pdf");
    expect(results[1]!.error?.message).toBe("Invalid PDF structure");
    expect(results[0]!.documentId).toBe(DOC_ID);
    expect(results[2]!.documentId).toBe(DOC_ID);
  });
});
