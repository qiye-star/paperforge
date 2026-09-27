/**
 * 单文件上传流水线——非 React、**永不 reject**（docs/plan/10 §2.3、docs/rebuild/10 §1.2/§1.3/§1.5）。
 *
 * ## 为什么"永不 reject"是硬契约，不是风格
 *
 * 文件级并发由 `@jianti/domain` 的 `createDynamicConcurrencyController` 驱动，它的契约是
 * **operation 只要 reject 一次就中止整批**（见 `upload-concurrency.ts`：`.catch` 里直接
 * `rejectPromise`）。一份损坏的 PDF 若把异常抛出去，同批次其余 99 份文件会被一起丢掉——所以
 * 本文件把整条流程包在一层 try/catch 里，任何失败都收敛成一个带标记的
 * `FilePipelineResult`（`"failed"` / `"page_locked"`；查重拦截是 `"duplicate_name"` /
 * `"duplicate_content"`，不算失败），返回类型里没有 `throw` 这一条路。
 * `useUploadOrchestration` 那层还会再包一道网（防止将来有人往 deps 里塞会 reject 的实现）。
 *
 * ## 单个文件的流程（编号对照 docs/plan/10 §2.3）
 *
 * 1. 读字节、算整卷 SHA-256（纯客户端，不发网络请求）。
 * 2. pdf.js 开卷拿 `numPages`。**不是合法 PDF 就地收敛成 `failed`，不是抛**。
 * 3. `POST /documents {name, pageCount, checksum, allowDuplicateName, …元数据}` → `{documentId, dedup, status}`。
 *    `dedup: true` 且状态**不是** `uploading` ⇒ 立即短路（不票据、不上传、不确认），只做一次
 *    `qk.documents()` 失效；`dedup: true` 且状态**仍是** `uploading` ⇒ 那是上一次「没配模型」
 *    时停在 `waiting_model`（或入队被同内容拦下）的同一份文件，**从第 4 步续跑**（docs/rebuild/10
 *    §1.5，见正文注释）。409 `duplicate_document_name` ⇒ 终态 `duplicate_name`，什么都还没传
 *    （docs/rebuild/10f §二）。
 * 4. 未去重：`original` 票据 → multipart 直传 MinIO → `POST /documents/{id}/confirm-upload`。
 * 5. 逐页循环，**同一文件内部严格串行**（并发只发生在文件层面，docs/rebuild/10 §1.4）：
 *    渲染（scale 1.65 / JPEG 0.9，canvas 在 toBlob 回调里已释放）→ `buildPageArtifacts`
 *    （文字层 + 图片候选 + XObject 位图）→ `page` 票据 + 直传 → `POST /documents/{id}/pages`
 *    确认 → 本页的 XObject 位图直传。409 `page_content_locked` 收敛成专属结果。
 * 6. `GET /models`：没有已启用配置就停在 `waiting_model`——**这是合法静止态不是失败**，原卷与
 *    页图都已落盘，配好模型后重试不会重传（docs/rebuild/10 §1.5）。
 * 7. `POST /documents/{id}/queue` 带**文档级** `textParseResult`（T11 的 `buildTextParseResult`）与
 *    `allowDuplicateContent`。409 `duplicate_document_content` ⇒ 终态 `duplicate_content`，文档停在
 *    `uploading`、不建任务（docs/rebuild/10f §三）。
 * 8. SSE 绑定不在这里——那是 React 层的事（`useUploadOrchestration` 里 `activeDocumentId` 一变
 *    就 `useDocumentEvents(...)`），本文件保持零 React 依赖。
 *
 * ## 确认页图时传的是**像素**尺寸，不是 pt
 *
 * `POST /documents/{id}/pages` 的 `width`/`height` 是服务端 Pillow 解码后要断言的**实际像素**
 * 尺寸（后端 `confirm_page_upload` 的尺寸断言：声明撒谎会让整页 bbox 永久错位）。T11 的
 * `PageArtifacts.width/height` 是 `page.view` 的 **pt** 页面尺寸，**不能**拿来当确认参数；
 * 要传的是 `RenderedPage.width/height`（`getViewport({scale})` 取整后的像素）。这一处是 T11
 * review 明确点名的陷阱，`runFilePipeline.test.ts` 用精确 body 断言把它钉死。
 *
 * ## deps 全部可注入
 *
 * 14 个 IO 接缝（hash / pdf 开卷 / 渲染 / 产物提取 / 装配 / 五个 api 调用 / 三个票据上传 /
 * 文档变更通知）都在 `FilePipelineDeps` 上，`pipelineIo.ts::createUploadPipelineDeps` 提供真实
 * 缺省。因此本文件的测试给一份纯内存假 deps 就能跑，不需要浏览器、不需要 jsdom、不需要
 * 真 pdfjs。
 */

import type {
  ConfirmOriginalUploadRequest,
  ConfirmOriginalUploadResult,
  DocumentCreateRequest,
  DocumentCreateResult,
  ModelProfileList,
  QueueDocumentRequest,
  QueueDocumentResult,
  UploadTicket,
} from "@jianti/api-client";

import type {
  BuildPageArtifactsOptions,
  PageArtifacts,
  PdfPageLike,
} from "../hooks/buildPageArtifacts";
import type { TextParseResult } from "../hooks/buildTextParseResult";
import type { PdfPageRenderTarget, RenderPdfOptions } from "../hooks/usePdfPageRenderer";
import type { Sha256Input } from "./checksum";
import {
  duplicateContentFromError,
  duplicateNameFromError,
  type DuplicateInfo,
} from "./duplicateDocument";
import type { ConfirmPageUploadRequest, ConfirmPageUploadResult } from "./pipelineIo";
import type { ImageContentType, UploadedPage, XobjectImage } from "./uploadTicket";

// ── 结果标记 ────────────────────────────────────────────────

/**
 * 单文件流水线的终态——**闭集**，UI 只需 switch 这七个。
 *
 * | 标记 | 含义 | 后续 |
 * |---|---|---|
 * | `completed` | 已排队识题，SSE 可以绑了 | 跳审核 |
 * | `deduped` | 该租户已有同 checksum 的**可用**文档（状态非 `uploading`），后端直接复用 | 跳审核（既有文档） |
 * | `duplicate_name` | 同名文档已存在（409 `duplicate_document_name`），**没建行、什么都没传**（`documentId` 为 `null`） | 查看已有的 / 仍然上传 |
 * | `duplicate_content` | 入队时逐页文字与已入队的文档一致（409 `duplicate_document_content`）；`documentId` 是**这次上传**的，停在 `uploading` | 用已有的 / 仍然识别 |
 * | `waiting_model` | 原卷+页图已落盘，但没有任何已启用的模型配置（带回 `documentId`） | 配好模型后重试（不会重传） |
 * | `page_locked` | 目标页已有下游数据，拒绝覆盖（409 `page_content_locked`） | 新建试卷重新上传 |
 * | `failed` | 其余一切（损坏 PDF、网络、存储校验失败……） | 看 `error.code` |
 *
 * `duplicate_*` 两个**不是失败**（docs/rebuild/10f §2.3）：`error` 为 `null`，已有文档的信息在 `duplicate` 上。
 */
export type FilePipelineStatus =
  | "completed"
  | "deduped"
  | "duplicate_name"
  | "duplicate_content"
  | "waiting_model"
  | "page_locked"
  | "failed";

export interface PipelineError {
  /** 机器可读：`invalid_pdf` / `page_content_locked` / 后端 RFC7807 的 `code` / 兜底 `pipeline_error`。 */
  code: string;
  /** 中文，给人看。业务分支只认 `code`。 */
  message: string;
  /** 仅 `page_locked` 时给出锁住的页码——"新建试卷重新上传"提示要指向它。 */
  pageNumber?: number;
}

/** XObject 位图的健康计数——`degraded` 是"只有几何、没有位图/编码失败"的张数（T11 标记的 spike）。 */
export interface XobjectHealth {
  encoded: number;
  degraded: number;
}

export interface FilePipelineResult {
  status: FilePipelineStatus;
  /** 原始文件名——进度表与结果列表都按它索引。 */
  fileName: string;
  /** 走到 `POST /documents` 之后才有；`failed` 发生在更早阶段、或 `duplicate_name`（没建行）时为 `null`。 */
  documentId: string | null;
  pageCount: number | null;
  /** 成功确认的页数（`waiting_model` / `page_locked` 时是中断前的进度）。 */
  uploadedPages: number;
  xobjects: XobjectHealth;
  error: PipelineError | null;
  /** 仅 `duplicate_name`（`kind: "name"`）/ `duplicate_content`（`kind: "content"`）有：已有的那份文档。 */
  duplicate: DuplicateInfo | null;
}

/** 单文件进度回调的阶段——UI 的进度行直接照这个 switch。 */
export type PipelineStage =
  | "hashing"
  | "opening"
  | "registering"
  | "uploading_original"
  | "rendering"
  | "uploading_page"
  | "checking_models"
  | "queueing"
  | "importing_answers"
  | "done";

export interface FileProgress {
  fileName: string;
  stage: PipelineStage;
  pageNumber?: number;
  pageCount?: number;
  uploadedPages?: number;
  /** 答案卷导入：已提交的批次数与总批次数（其余流程为 `undefined`）。 */
  batch?: number;
  batchCount?: number;
}

// ── 输入 / IO 接缝 ───────────────────────────────────────────

/**
 * 本流水线需要的最小文件形状——DOM `File` 天然满足（`arrayBuffer()` 可安全重复调用，
 * docs/rebuild/10 §2.3 第 1 步）。
 *
 * 刻意写成 `Blob & { name: string }` 而不是手搓 `{name, size, arrayBuffer()}`：`size` /
 * `arrayBuffer()` 本来就在 `Blob` 上，`uploadOriginal` 那条接缝要的也是 `Blob`——取交集后
 * 真实 `File` 直接传得进去，无需 `as Blob` 断言之类会掩盖类型错误的写法。测试用
 * `new File([bytes], "x.pdf")`（Node 20+ 全局有 `File`）即可，不必手写假对象。
 */
export type FileSource = Blob & { name: string };

/** `POST /documents` 的教育元数据（全部可选，缺省即不提交该键）。 */
export interface DocumentMetadataInput {
  subject?: string | null;
  grade?: string | null;
  sourceYear?: number | null;
  sourceExamType?: string | null;
  sourceRegion?: string | null;
  sourceTextbook?: string | null;
  sourceSchool?: string | null;
}

/**
 * pdf.js 一页的最小形状——`PdfPageLike`（T11 产物提取）+ `PdfPageRenderTarget`（T11 渲染）
 * 的并集。两个最小形状刻意不 import `pdfjs-dist`，这里沿用同一手法。
 */
export type PipelinePdfPage = PdfPageLike & PdfPageRenderTarget;

export interface PipelinePdfDocument {
  numPages: number;
  getPage(pageNumber: number): Promise<PipelinePdfPage>;
}

/**
 * 单文件流水线的全部 IO 接缝。字段刻意**扁平**（而非按 pdf/api/tickets 分组）：
 * 测试只想覆盖其中两三个时 `{...createUploadPipelineDeps(...), createDocument: fake}`
 * 就能表达，不必手搓嵌套对象。
 */
export interface FilePipelineDeps {
  hash(data: Sha256Input): Promise<string>;
  openPdf(bytes: ArrayBuffer): Promise<PipelinePdfDocument>;
  renderPages(options: RenderPdfOptions): Promise<void>;
  buildPageArtifacts(options: BuildPageArtifactsOptions): Promise<PageArtifacts>;
  buildTextParseResult(pages: readonly PageArtifacts[]): TextParseResult;

  createDocument(body: DocumentCreateRequest): Promise<DocumentCreateResult>;
  confirmUpload(
    documentId: string,
    body: ConfirmOriginalUploadRequest,
  ): Promise<ConfirmOriginalUploadResult>;
  confirmPageUpload(
    documentId: string,
    body: ConfirmPageUploadRequest,
  ): Promise<ConfirmPageUploadResult>;
  queueDocument(documentId: string, body: QueueDocumentRequest): Promise<QueueDocumentResult>;
  fetchModelProfiles(): Promise<ModelProfileList>;

  uploadOriginal(documentId: string, file: Blob, sha256: string): Promise<UploadTicket>;
  uploadPage(
    documentId: string,
    pageNumber: number,
    blob: Blob,
    contentType?: ImageContentType,
  ): Promise<UploadedPage>;
  uploadXobject(documentId: string, image: XobjectImage): Promise<void>;

  /** `qk.documents()` 失效——非 React 的流水线只暴露一个回调，由 hook 决定失效哪个 key。 */
  onDocumentsChanged(): void;
}

export interface RunFilePipelineInput {
  file: FileSource;
  deps: FilePipelineDeps;
  metadata?: DocumentMetadataInput;
  /** 排队时指定模型配置；不传则由服务端挑默认（`QueueDocumentRequest.profileId`）。 */
  profileId?: string | null;
  /**
   * 教师点了「仍然上传」/「仍然识别」（docs/rebuild/10f §2.3）：注册带 `allowDuplicateName: true`、
   * 入队带 `allowDuplicateContent: true`。缺省 `false`，两道查重照常拦。
   */
  allowDuplicate?: boolean;
  onProgress?: (progress: FileProgress) => void;
}

// ── 内部：把异常翻译成标记 ────────────────────────────────────

/**
 * `page_content_locked` 的专用文案（docs/rebuild/10 §三）。服务端的 `detail` 逐字相同，但这里
 * **按页码现拼**而不是透传 `err.detail`：文案是规格级常量，且必须带页码（`err.detail` 在
 * 解析失败/代理裸报错时可能为空）。业务分支只认 `code`，文案只给人看。
 */
export function pageContentLockedMessage(pageNumber: number): string {
  return `第 ${pageNumber} 页已有识别结果，不能用不同图片覆盖；请新建试卷重新上传`;
}

/**
 * 鸭子类型判断 `page_content_locked`——**故意不 `instanceof ApiError`**：流水线对注入的 deps
 * 不做类身份假设（测试里一个 `{code: "page_content_locked"}` 的轻量对象就够）。
 */
function isPageContentLocked(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { code?: unknown }).code === "page_content_locked"
  );
}

function errorCode(error: unknown, fallback: string): string {
  if (typeof error === "object" && error !== null && "code" in error) {
    const code = (error as { code?: unknown }).code;
    if (typeof code === "string" && code.length > 0) return code;
  }
  return fallback;
}

function errorMessage(error: unknown, fallback: string): string {
  if (error instanceof Error && error.message.length > 0) return error.message;
  if (typeof error === "string" && error.length > 0) return error;
  return fallback;
}

/**
 * 把任意异常翻成 `PipelineError`——`runAnswerImportPipeline.ts` 复用同一套翻译，避免两条
 * 流水线对"RFC7807 的 `code` 怎么取"各写一遍。
 */
export function toPipelineError(
  error: unknown,
  fallbackCode: string,
  fallbackMessage: string,
): PipelineError {
  return {
    code: errorCode(error, fallbackCode),
    message: errorMessage(error, fallbackMessage),
  };
}

/**
 * 渲染循环里遇到 `page_content_locked` 时抛这个**内部哨兵**，把"这是锁定"与"这是普通失败"
 * 分开——`renderPdfPages` 的回调不接受返回值来表达"提前终止"，但它会原样向上抛回调的异常。
 * 只有本文件构造它，不会泄漏到 deps 之外。
 */
class PageLockedSignal extends Error {
  constructor(readonly pageNumber: number) {
    super(pageContentLockedMessage(pageNumber));
    this.name = "PageLockedSignal";
  }
}

// ── 入口 ────────────────────────────────────────────────────

function emptyResult(fileName: string): FilePipelineResult {
  return {
    status: "failed",
    fileName,
    documentId: null,
    pageCount: null,
    uploadedPages: 0,
    xobjects: { encoded: 0, degraded: 0 },
    error: null,
    duplicate: null,
  };
}

function buildCreateBody(
  file: FileSource,
  pageCount: number,
  checksum: string,
  metadata: DocumentMetadataInput | undefined,
  allowDuplicateName: boolean,
): DocumentCreateRequest {
  const body: DocumentCreateRequest = { name: file.name, pageCount, checksum, allowDuplicateName };
  if (!metadata) return body;
  const optional: Array<keyof DocumentMetadataInput> = [
    "subject",
    "grade",
    "sourceYear",
    "sourceExamType",
    "sourceRegion",
    "sourceTextbook",
    "sourceSchool",
  ];
  for (const key of optional) {
    const value = metadata[key];
    // 只提交有值的键——`DocumentCreateRequest` 全是可选字段，缺省即 `None`。
    if (value !== undefined && value !== null) {
      // 逐键赋值而不是展开：`DocumentCreateRequest` 是纯可选对象，展开会丢掉类型收窄。
      (body as Record<string, unknown>)[key] = value;
    }
  }
  return body;
}

/**
 * 跑完一个文件的整条链路，**任何情况下都 resolve 成带标记的结果，绝不 reject**。
 */
export async function runFilePipeline(input: RunFilePipelineInput): Promise<FilePipelineResult> {
  const { file, deps } = input;
  const allowDuplicate = input.allowDuplicate ?? false;
  const result = emptyResult(file.name);
  const progress = (stage: PipelineStage, extra?: Partial<FileProgress>): void => {
    input.onProgress?.({ fileName: file.name, stage, ...extra });
  };

  try {
    // 1. 整卷字节 → SHA-256（纯客户端）。
    progress("hashing");
    const bytes = await file.arrayBuffer();
    const checksum = await deps.hash(bytes);

    // 2. pdf.js 开卷。损坏/加密/非 PDF 都在这里就地失败，不往外抛。
    progress("opening");
    let pdf: PipelinePdfDocument;
    try {
      pdf = await deps.openPdf(bytes);
    } catch (cause) {
      return fail(result, {
        code: "invalid_pdf",
        message: errorMessage(cause, `${file.name} 不是有效的 PDF`),
      });
    }
    const pageCount = pdf.numPages;
    result.pageCount = pageCount;

    // 3. 注册文档（服务端先按租户 + checksum 去重，没命中再查同名）。
    progress("registering", { pageCount });
    let created: DocumentCreateResult;
    try {
      created = await deps.createDocument(
        buildCreateBody(file, pageCount, checksum, input.metadata, allowDuplicate),
      );
    } catch (cause) {
      // 同名拦截（docs/rebuild/10f §二）：服务端没建行，原卷与页图都还没传——就停在这里，
      // 不失效列表（什么都没变），等教师选「查看已有的」或「仍然上传」。
      const duplicate = duplicateNameFromError(cause);
      if (!duplicate) throw cause;
      progress("done", { pageCount });
      return { ...result, status: "duplicate_name", duplicate };
    }
    result.documentId = created.documentId;
    // 无论是否去重都失效一次列表（docs/plan/10 §2.3 第 3 步）。
    deps.onDocumentsChanged();

    // ── 去重命中 ≠ "这份文件已经导完了"，不能无条件短路 ──────────────────────────
    //
    // 后端 `POST /documents` 的去重谓词是 `tenant_id + checksum + status != 'failed'`，命中的
    // 既有行被原样复用——其中包含上一次「没配模型」时停在 `waiting_model` 的那份：它的状态仍是
    // `uploading`（原卷与每一页页图都已落盘，只是没入队）。这种命中若直接返回 `deduped`，用户
    // 配好模型后重试就永远到不了模型检查与入队那两步，而 docs/rebuild/10 §1.5 与验收清单第 8
    // 条要求的正是「配好模型后直接重试，不用重新上传」。所以必须按状态分流：
    //
    //   `uploading`  ⇒ **续跑**：不 return，落到下面第 4 步重走一遍。confirm-upload 对同一个 key
    //                  幂等；逐页确认会因为这一页的 checksum 与既有页相同而命中后端
    //                  `decide_page_overwrite` 的 `NOOP`（原样返回既有页面、零写入）——**`NOOP`
    //                  分支存在的理由就是让这种重试安全**，别把这段"重走"当成多余的网络往返删掉。
    //                  「仍然识别」（docs/rebuild/10f §2.3）也走这条：入队被同内容拦下的文档还是
    //                  `uploading`，带 `allowDuplicate` 重跑时 checksum 命中它自己，续跑到入队。
    //   其余状态     ⇒ 真正已导入的既有文档（`extracting` / `reviewing` / `complete`），保持终态
    //                  `deduped`，绝不重新入队。
    if (created.dedup && created.status !== "uploading") {
      progress("done", { pageCount });
      return { ...result, status: "deduped" };
    }

    // 4. 原卷：票据 → multipart 直传 → 确认落地。
    progress("uploading_original", { pageCount });
    const originalTicket = await deps.uploadOriginal(created.documentId, file, checksum);
    await deps.confirmUpload(created.documentId, { key: originalTicket.key });

    // 5. 逐页（**同一文件内严格串行**——渲染循环本身就是串行的）。
    const artifacts: PageArtifacts[] = [];
    progress("rendering", { pageCount, uploadedPages: 0 });

    await deps.renderPages({
      doc: pdf,
      onPage: async (rendered) => {
        progress("uploading_page", {
          pageCount,
          pageNumber: rendered.pageNumber,
          uploadedPages: result.uploadedPages,
        });

        // 渲染之后取同一页（pdf.js 按页号缓存，二次 `getPage` 很便宜）——`buildPageArtifacts`
        // 必须在 render 之后调用，否则 `page.objs` 里的 XObject 位图还没回填（T11 文件头 spike）。
        const page = await pdf.getPage(rendered.pageNumber);
        const pageArtifacts = await deps.buildPageArtifacts({
          page,
          pageNumber: rendered.pageNumber,
        });
        artifacts.push(pageArtifacts);
        for (const image of pageArtifacts.images) {
          if (image.encoded) result.xobjects.encoded += 1;
          else result.xobjects.degraded += 1;
        }

        // 页图：算这一页 blob 自己的 SHA-256 → `page` 票据 → 直传。
        const uploaded = await deps.uploadPage(
          created.documentId,
          rendered.pageNumber,
          rendered.blob,
        );

        // 确认：**像素**尺寸（不是 pt）+ blob 的 sha256（后端 NOOP 判定依赖它）+ T11 的文字层/图片假设。
        try {
          await deps.confirmPageUpload(created.documentId, {
            key: uploaded.ticket.key,
            pageNumber: rendered.pageNumber,
            contentType: "image/jpeg",
            width: rendered.width,
            height: rendered.height,
            checksum: uploaded.sha256,
            textLayer: pageArtifacts.textLayer,
            imageHypotheses: pageArtifacts.imageHypotheses,
          });
        } catch (cause) {
          if (isPageContentLocked(cause)) throw new PageLockedSignal(rendered.pageNumber);
          throw cause;
        }
        result.uploadedPages += 1;

        // XObject 位图（只有几何、没有位图的那批计数已在上面的 health 里体现，不在这里重数）。
        for (const image of pageArtifacts.images) {
          if (!image.encoded) continue;
          await deps.uploadXobject(created.documentId, {
            sha256: image.encoded.sha256,
            contentType: image.encoded.contentType,
            size: image.encoded.size,
            blob: image.encoded.blob,
          });
        }
      },
    });

    // 6. 模型可用性——没有已启用配置就停在 `waiting_model`（合法静止态）。
    progress("checking_models", { pageCount, uploadedPages: result.uploadedPages });
    const profiles = await deps.fetchModelProfiles();
    if (!profiles.items.some((profile) => profile.enabled)) {
      progress("done", { pageCount, uploadedPages: result.uploadedPages });
      return { ...result, status: "waiting_model" };
    }

    // 7. 入队：带文档级 textParseResult（T11 的装配器）。
    progress("queueing", { pageCount, uploadedPages: result.uploadedPages });
    const queueBody: QueueDocumentRequest = {
      allowDuplicateContent: allowDuplicate,
      textParseResult: { ...deps.buildTextParseResult(artifacts) },
    };
    if (input.profileId) queueBody.profileId = input.profileId;
    try {
      await deps.queueDocument(created.documentId, queueBody);
    } catch (cause) {
      // 同内容拦截（docs/rebuild/10f §三）：文档保持 `uploading`、不建任务。`documentId` 留着的是
      // **这次上传**的那份——「用已有的」要删的就是它，「仍然识别」续跑的也是它。
      const duplicate = duplicateContentFromError(cause);
      if (!duplicate) throw cause;
      progress("done", { pageCount, uploadedPages: result.uploadedPages });
      return { ...result, status: "duplicate_content", duplicate };
    }
    deps.onDocumentsChanged();

    progress("done", { pageCount, uploadedPages: result.uploadedPages });
    return { ...result, status: "completed" };
  } catch (cause) {
    if (cause instanceof PageLockedSignal) {
      return {
        ...result,
        status: "page_locked",
        error: {
          code: "page_content_locked",
          message: pageContentLockedMessage(cause.pageNumber),
          pageNumber: cause.pageNumber,
        },
      };
    }
    return fail(result, toPipelineError(cause, "pipeline_error", `${file.name} 上传失败`));
  }
}

function fail(result: FilePipelineResult, error: PipelineError): FilePipelineResult {
  return { ...result, status: "failed", error };
}
