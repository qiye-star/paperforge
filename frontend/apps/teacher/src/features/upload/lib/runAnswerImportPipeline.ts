/**
 * 答案卷补充导入流水线——docs/plan/10 §2.6、docs/rebuild/10 §2.6（五项硬伤）。
 *
 * ## 复用同一条票据路径，不另起一条
 *
 * 答案卷 PDF 作为它**自己真正的 `Document`** 上传（渲染 → 页图票据 → 直传 → `POST /pages`
 * 确认），这样它才有真的存储 key 与真的 `pages` 行——这正是硬伤 #4（"答案图永远裁不出来"）
 * 成立的前提。因此本文件**不重造** `runFilePipeline` 的每一段，而是：
 *
 * - 同一套 deps（`FilePipelineDeps`）——`renderPages` / `uploadPage` / `confirmPageUpload` /
 *   `uploadOriginal` / `createDocument` / `confirmUpload` 原样调用；
 * - 只是渲染参数换成旧系统 `lib/client-answer-images.ts` 的原值：**scale 1.45 / JPEG 0.88 /
 *   最多 80 页 / 60 MB 上限**；
 * - **绝不入队**（不调 `queueDocument`、不查 `fetchModelProfiles`）——答案卷不是识题目标，
 *   它只是给目标卷补答案的素材；
 * - 页图不带 `textLayer`/`imageHypotheses`：答案卷不需要双路解析，确认请求省略这两个可选字段。
 *
 * 之后把已落盘的**页码**分批（**每批 4 页**）POST 给
 * `POST /documents/{targetId}/answer-imports/batches`，带同一个 `importId` 跨批累计，
 * 最后一批 `final: true`。服务端另有 `MAX_BATCH_PAGES = 20` 的成本护栏，4 是前端自己的
 * 旧系统取值（docs/rebuild/10 §2.6 第 2 步）。
 *
 * ## 与旧实现的三处刻意偏离
 *
 * 1. **`toBlob` 而不是 `toDataURL`**：文档 10 字面写 `toDataURL("image/jpeg", 0.88)`，但
 *    文档 06 把"答案导入直接收 base64 dataURL 的 JSON body"列为要消灭的反模式；落盘存储也
 *    要求走票据。这里用和其他页图完全相同的 blob 路径。
 * 2. **服务端读图，不重发字节**：batch 请求体只有 `sourceDocumentId + pageNumbers`。
 * 3. **`overwrite` 是显式布尔**（契约裁定 #4），默认 `false` 只填空。
 *
 * 返回结果**永不 reject**（同 `runFilePipeline` 的理由：批量上传里一份坏文件不该拖垮整批）。
 *
 * ## 导入查重（docs/rebuild/10f §一）
 *
 * 答案卷也经过 `POST /documents`，所以同名拦截（②）在这里同样生效：409 `duplicate_document_name`
 * ⇒ 终态 `duplicate_name`（不是失败），什么都没传、不提交批次；教师点「仍然上传」就带
 * `allowDuplicate: true` 重跑。答案卷**不入队**，同内容拦截（③）在这条流水线里不会发生。
 */

import {
  submitAnswerImportBatch,
  type AnswerImportBatchRequest,
  type AnswerImportOut,
  type components,
  type DocumentCreateResult,
} from "@jianti/api-client";

/**
 * `processing | complete | failed`——api-client 只为 OpenAPI 具名 schema 建了 alias
 * （`AnswerImportOut` / `AnswerImportBatchRequest`），这个枚举值没有自己的 alias，照
 * `pipelineIo.ts` 的做法从 `components["schemas"]` 取，不手抄字面量联合。
 */
type AnswerImportStatus = components["schemas"]["AnswerImportStatus"];

import { duplicateNameFromError, type DuplicateNameInfo } from "./duplicateDocument";
import {
  createUploadPipelineDeps,
  type CreateUploadPipelineDepsOptions,
} from "./pipelineIo";
import {
  toPipelineError,
  type FilePipelineDeps,
  type FileProgress,
  type FileSource,
  type PipelineError,
  type PipelinePdfDocument,
  type PipelineStage,
} from "./runFilePipeline";

// ── 旧系统取值（lib/client-answer-images.ts，逐字搬运）────────────────

/** 答案卷渲染缩放——旧系统原值（识题页是 1.65）。 */
export const ANSWER_RENDER_SCALE = 1.45;
/** 答案卷 JPEG 质量——旧系统原值（识题页是 0.9）。 */
export const ANSWER_JPEG_QUALITY = 0.88;
/** 答案卷页数上限——旧系统原值（识题卷无此上限）。 */
export const ANSWER_MAX_PAGES = 80;
/** 答案卷文件大小上限 60 MB——旧系统原值。 */
export const ANSWER_MAX_BYTES = 60 * 1024 * 1024;
/** 每批提交的页数——旧系统原值（服务端护栏是 20）。 */
export const ANSWER_IMPORT_BATCH_SIZE = 4;

/** 旧文案：`${file.name} 超过 60 MB`（code 是新增的机器可读标识）。 */
export function answerFileTooLargeMessage(fileName: string): string {
  return `${fileName} 超过 60 MB`;
}
/** 旧文案：`答案 PDF 最多 80 页`。 */
export const ANSWER_TOO_MANY_PAGES_MESSAGE = "答案 PDF 最多 80 页";

// ── 结果 ────────────────────────────────────────────────────

/** `duplicate_name`：同名文档已存在，没建行、没提交批次（docs/rebuild/10f §二）——不是失败。 */
export type AnswerImportPipelineStatus = "completed" | "duplicate_name" | "failed";

/** 四类分区的统计——`answer_matching.AnswerMatchResult` 同名同义。 */
export interface AnswerImportStats {
  importId: string;
  status: AnswerImportStatus;
  matchCount: number;
  lowConfidenceNumbers: string[];
  unknownNumbers: string[];
  missingNumbers: string[];
}

export interface AnswerImportPipelineResult {
  status: AnswerImportPipelineStatus;
  fileName: string;
  /** 答案卷自己那份 `Document` 的 id（去重命中时是既有文档）——`sourceDocumentId` 的值。 */
  sourceDocumentId: string | null;
  /** 跨批累计的导入 id；失败时若服务端回了 `extra.importId` 也带出，供带同一个 id 重试。 */
  importId: string | null;
  uploadedPages: number;
  batchCount: number;
  /** 只有成功走完（含 `final: true` 那批）才有。 */
  stats: AnswerImportStats | null;
  error: PipelineError | null;
  /** 仅 `duplicate_name` 有：最近一份同名文档。 */
  duplicate: DuplicateNameInfo | null;
}

// ── 分页 ────────────────────────────────────────────────────

/**
 * 把页码切成每批 `ANSWER_IMPORT_BATCH_SIZE` 页。纯函数、稳定顺序、不改输入。
 *
 * 空输入返回 `[]`（调用方据此避免一次 0 页的 batch 请求——服务端会对空 `pageNumbers[0]`
 * 抛 IndexError/校验错误）。
 */
export function chunkPageNumbers(
  pageNumbers: readonly number[],
  size: number = ANSWER_IMPORT_BATCH_SIZE,
): number[][] {
  if (size < 1) throw new Error("batch size must be >= 1");
  const batches: number[][] = [];
  for (let index = 0; index < pageNumbers.length; index += size) {
    batches.push(pageNumbers.slice(index, index + size));
  }
  return batches;
}

// ── 输入 / deps ──────────────────────────────────────────────

/**
 * 复用 `FilePipelineDeps` 全部接缝（答案卷走的是同一套 create/confirm/pages 路径），只多一个
 * batch 提交。`queueDocument` / `fetchModelProfiles` / `buildPageArtifacts` /
 * `buildTextParseResult` / `uploadXobject` 在**本流水线里用不到**——留在类型里是为了让
 * `createAnswerImportPipelineDeps` 能直接复用 `createUploadPipelineDeps`，同时测试可以注入
 * 这些接缝的 spy 来断言"答案卷从不入队"（`runAnswerImportPipeline.test.ts` 正是这么做的）。
 */
export type AnswerImportPipelineDeps = FilePipelineDeps & {
  submitAnswerImportBatch(documentId: string, body: AnswerImportBatchRequest): Promise<AnswerImportOut>;
};

export interface RunAnswerImportPipelineInput {
  /** 答案卷 PDF。 */
  file: FileSource;
  /** 目标卷（`content_kind = questions_only` 的那份文档）的 id——batches 打在它身上。 */
  targetDocumentId: string;
  deps: AnswerImportPipelineDeps;
  /** 显式覆盖已有答案（默认 `false` 只填空，docs/rebuild/10 §2.6 硬伤 #3）。 */
  overwrite?: boolean;
  /** 教师点了「仍然上传」：注册带 `allowDuplicateName: true`（docs/rebuild/10f §2.3）。缺省 `false`。 */
  allowDuplicate?: boolean;
  onProgress?: (progress: FileProgress) => void;
}

/**
 * 组一份答案卷 deps：真实缺省 + 逐字段覆盖。与 `createUploadPipelineDeps` 共用同一批真实
 * 实现，只是把 batch 提交接口一并绑上。
 */
export function createAnswerImportPipelineDeps(
  options: CreateUploadPipelineDepsOptions,
): AnswerImportPipelineDeps {
  return { ...createUploadPipelineDeps(options), submitAnswerImportBatch };
}

// ── 入口 ────────────────────────────────────────────────────

function emptyResult(fileName: string): AnswerImportPipelineResult {
  return {
    status: "failed",
    fileName,
    sourceDocumentId: null,
    importId: null,
    uploadedPages: 0,
    batchCount: 0,
    stats: null,
    error: null,
    duplicate: null,
  };
}

/** 从任意异常里尽力抠出服务端挂的 `importId`（RFC7807 的 `extra`，见 answer_imports.py 的失败分支）。 */
function importIdFromError(error: unknown): string | null {
  if (typeof error !== "object" || error === null) return null;
  const extra = (error as { extra?: unknown }).extra;
  if (typeof extra !== "object" || extra === null) return null;
  const value = (extra as { importId?: unknown }).importId;
  return typeof value === "string" && value.length > 0 ? value : null;
}

/**
 * 跑完一份答案卷：上传自成文档 → 每 4 页一批提交匹配。**永不 reject**。
 */
export async function runAnswerImportPipeline(
  input: RunAnswerImportPipelineInput,
): Promise<AnswerImportPipelineResult> {
  const { file, deps, targetDocumentId } = input;
  const result = emptyResult(file.name);
  const progress = (stage: PipelineStage, extra?: Partial<FileProgress>): void => {
    input.onProgress?.({ fileName: file.name, stage, ...extra });
  };

  try {
    // 上限一：60 MB——先于任何网络请求与解码（旧系统同一处）。
    if (file.size > ANSWER_MAX_BYTES) {
      return fail(result, {
        code: "answer_file_too_large",
        message: answerFileTooLargeMessage(file.name),
      });
    }

    progress("hashing");
    const bytes = await file.arrayBuffer();
    const checksum = await deps.hash(bytes);

    progress("opening");
    let pdf: PipelinePdfDocument;
    try {
      pdf = await deps.openPdf(bytes);
    } catch (cause) {
      return fail(result, {
        code: "invalid_pdf",
        message: toPipelineError(cause, "invalid_pdf", "答案卷不是有效的 PDF").message,
      });
    }

    // 上限二：80 页——开卷后立刻判，不做任何渲染。
    if (pdf.numPages > ANSWER_MAX_PAGES) {
      return fail(result, { code: "answer_pdf_too_many_pages", message: ANSWER_TOO_MANY_PAGES_MESSAGE });
    }
    const pageCount = pdf.numPages;
    const allPages = Array.from({ length: pageCount }, (_, index) => index + 1);

    // 答案卷自成文档（去重命中则复用既有文档，其 pages 行早已存在）。
    progress("registering", { pageCount });
    let created: DocumentCreateResult;
    try {
      created = await deps.createDocument({
        name: file.name,
        pageCount,
        checksum,
        allowDuplicateName: input.allowDuplicate ?? false,
      });
    } catch (cause) {
      // 同名拦截：没建行、什么都没传，就停在这里等教师选（不失效列表——什么都没变）。
      const duplicate = duplicateNameFromError(cause);
      if (!duplicate) throw cause;
      progress("done", { pageCount });
      return { ...result, status: "duplicate_name", duplicate };
    }
    result.sourceDocumentId = created.documentId;
    deps.onDocumentsChanged();

    if (!created.dedup) {
      progress("uploading_original", { pageCount });
      const originalTicket = await deps.uploadOriginal(created.documentId, file, checksum);
      await deps.confirmUpload(created.documentId, { key: originalTicket.key });

      progress("rendering", { pageCount, uploadedPages: 0 });
      await deps.renderPages({
        doc: pdf,
        scale: ANSWER_RENDER_SCALE,
        quality: ANSWER_JPEG_QUALITY,
        onPage: async (rendered) => {
          progress("uploading_page", {
            pageCount,
            pageNumber: rendered.pageNumber,
            uploadedPages: result.uploadedPages,
          });
          const uploaded = await deps.uploadPage(
            created.documentId,
            rendered.pageNumber,
            rendered.blob,
          );
          // 答案卷页图不带文字层/图片假设（省略可选字段即 null）。
          await deps.confirmPageUpload(created.documentId, {
            key: uploaded.ticket.key,
            pageNumber: rendered.pageNumber,
            contentType: "image/jpeg",
            width: rendered.width,
            height: rendered.height,
            checksum: uploaded.sha256,
          });
          result.uploadedPages += 1;
        },
      });
    }

    // 分批提交匹配——带同一个 importId 跨批累计，最后一批 final。
    const batches = chunkPageNumbers(allPages);
    result.batchCount = batches.length;
    let importId: string | null = null;
    let last: AnswerImportOut | null = null;
    for (const [index, pageNumbers] of batches.entries()) {
      progress("importing_answers", {
        pageCount,
        uploadedPages: result.uploadedPages,
        batch: index + 1,
        batchCount: batches.length,
      });
      const body: AnswerImportBatchRequest = {
        sourceDocumentId: created.documentId,
        sourceName: file.name,
        final: index === batches.length - 1,
        pageNumbers,
        overwrite: input.overwrite ?? false,
      };
      if (importId) body.importId = importId;
      const response = await deps.submitAnswerImportBatch(targetDocumentId, body);
      importId = response.importId;
      result.importId = importId;
      last = response;
    }

    result.stats = last
      ? {
          importId: last.importId,
          status: last.status,
          matchCount: last.matches.length,
          lowConfidenceNumbers: last.lowConfidenceNumbers,
          unknownNumbers: last.unknownNumbers,
          missingNumbers: last.missingNumbers,
        }
      : null;

    progress("done", { pageCount, uploadedPages: result.uploadedPages });
    return { ...result, status: "completed" };
  } catch (cause) {
    // 失败也尽量把 importId 带出去（首调就失败时它只在 `extra` 里），带同一个 id 重试是幂等的。
    if (!result.importId) result.importId = importIdFromError(cause);
    return fail(
      result,
      toPipelineError(cause, "answer_import_error", `${file.name} 答案导入失败`),
    );
  }
}

function fail(
  result: AnswerImportPipelineResult,
  error: PipelineError,
): AnswerImportPipelineResult {
  return { ...result, status: "failed", error };
}
