/**
 * `runFilePipeline` 的**真实 IO 缺省**——把可注入接缝（`FilePipelineDeps`）绑到 app 里真正用的
 * 实现上。流水线本体（`runFilePipeline.ts`）不 import 任何浏览器/pdfjs/api-client，这一层才是
 * 边界：pdfjs 开卷、`apiFetchJson` 打页面确认端点、T11 的三个票据直传。
 *
 * ## 为什么不直接 `fetch`
 *
 * 本模块所有后端调用都走 `@jianti/api-client` 的 `apiFetchJson`（自动带 Bearer/`X-Tenant-Id`、
 * 401 刷新、RFC7807 错误、幂等重试）。唯一的例外是 `submitToTicket`——它是 MinIO 预签名
 * multipart 直传，**全前端唯一一处合法绕过 `apiFetch` 的地方**，理由写在 `uploadTicket.ts`
 * 与 api-client 的 `queries/files.ts` 顶部（SigV4 equals 条件、MinIO 绝对地址、服务端限体积靠
 * POST 策略）。
 *
 * ## `confirmPageUpload` 为什么补在这里而不是 api-client
 *
 * T9 的 `queries/documents.ts` 落了 create / confirm-upload / queue / get / list，**没有**落
 * `POST /documents/{id}/pages` 的页面确认（T11 只落了票据直传，没人需要确认调用）。它是一条
 * 纯转发，包在 `apiFetchJson` 上就够，没必要为了它去动另一个包（本任务的文件边界是
 * `features/upload/`）。将来别的功能也要确认页面时再上提到 `queries/documents.ts`，届时这里
 * 改成 re-export。
 */

import {
  apiFetchJson,
  jsonRequest,
  submitToTicket,
  type components,
} from "@jianti/api-client";

import { buildPageArtifacts } from "../hooks/buildPageArtifacts";
import { buildTextParseResult } from "../hooks/buildTextParseResult";
import { renderPdfPages } from "../hooks/usePdfPageRenderer";
import { sha256Hex } from "./checksum";
import type { FilePipelineDeps, PipelinePdfDocument } from "./runFilePipeline";
import {
  extensionForContentType,
  requestXobjectTicket,
  uploadOriginal,
  uploadPageImage,
  xobjectKey,
  type XobjectImage,
} from "./uploadTicket";
import {
  confirmUpload,
  createDocument,
  fetchModelProfiles,
  queueDocumentExtraction,
} from "@jianti/api-client";

// 页面确认端点在生成契约里没有具名 alias（T9 没为它建查询函数）——照 documents.ts 的做法从
// `components["schemas"]` 取，不手抄字段。
export type ConfirmPageUploadRequest = components["schemas"]["ConfirmPageUploadRequest"];
export type ConfirmPageUploadResult = components["schemas"]["ConfirmPageUploadResult"];

/** `POST /documents/{id}/pages`——T9 查询层缺失的那一条（见文件头说明）。 */
export async function confirmPageUpload(
  documentId: string,
  body: ConfirmPageUploadRequest,
): Promise<ConfirmPageUploadResult> {
  return apiFetchJson<ConfirmPageUploadResult>(
    `/documents/${encodeURIComponent(documentId)}/pages`,
    jsonRequest(body),
  );
}

/**
 * XObject 位图直传：`xobject` 用途票据 + 内容寻址文件名。
 *
 * 文件名走 T11 的 `xobjectKey(documentId, sha256, extension)` 而不是就地拼
 * `${sha256}.${extension}`——它逐字对照后端 `storage_keys.xobject_key`，前端唯一需要复刻的
 * 那一小段 key 模板收在一个地方（MinIO 的实际 key 由票据字段决定，这里的返回值只是 multipart
 * 的 `file` 字段名）。
 *
 * 命名带 `Bitmap` 后缀是为了与 `uploadTicket.ts::uploadXobjectImage`（同名同参、返回
 * `UploadTicket` 的票据级实现）区分——两者都从本 feature 的入口导出，同名会在 `index.ts` 撞车。
 */
export async function uploadXobjectBitmap(
  documentId: string,
  image: XobjectImage,
): Promise<void> {
  const ticket = await requestXobjectTicket({
    documentId,
    sha256: image.sha256,
    size: image.size,
    contentType: image.contentType,
  });
  const extension = extensionForContentType(image.contentType);
  await submitToTicket(ticket, image.blob, xobjectKey(documentId, image.sha256, extension));
}

/**
 * pdf.js 开卷。worker 用 Vite 的 `?url` 资源导入（`vite/client` 的 `*?url` 环境声明给出
 * `string` 类型），dev 与 build 都由 Vite 解析这个裸包路径——`pdfjs-dist` 没有 `exports` 映射，
 * `build/pdf.worker.min.mjs` 可直接取到（v6.3 实测存在）。
 *
 * 返回类型是 T11 渲染/提取两个最小形状的并集；pdfjs 的 `PDFDocumentProxy`/`PDFPageProxy` 结构
 * 上满足它（`view`/`getTextContent`/`getOperatorList`/`objs`/`getViewport`/`render`），但两套
 * 类型是**独立声明**的最小形状，转换处保留一次显式断言并在此说明，不静默 `any`。
 */
export async function openPdfDocument(bytes: ArrayBuffer): Promise<PipelinePdfDocument> {
  const pdfjs = await import("pdfjs-dist");
  const workerSrc = (await import("pdfjs-dist/build/pdf.worker.min.mjs?url")).default;
  pdfjs.GlobalWorkerOptions.workerSrc = workerSrc;
  const doc = await pdfjs.getDocument({ data: new Uint8Array(bytes) }).promise;
  return doc as unknown as PipelinePdfDocument;
}

export interface CreateUploadPipelineDepsOptions extends Partial<FilePipelineDeps> {
  /** 每次文档状态变化时让 `qk.documents()` 失效（React Query 在 hook 层注入）。 */
  onDocumentsChanged: FilePipelineDeps["onDocumentsChanged"];
}

/**
 * 组一份真实 deps，`overrides` 逐字段盖过缺省——测试注入假实现、生产不传。
 */
export function createUploadPipelineDeps(
  options: CreateUploadPipelineDepsOptions,
): FilePipelineDeps {
  const { onDocumentsChanged, ...overrides } = options;
  return {
    hash: sha256Hex,
    openPdf: openPdfDocument,
    renderPages: renderPdfPages,
    buildPageArtifacts,
    buildTextParseResult,
    createDocument,
    confirmUpload,
    confirmPageUpload,
    queueDocument: queueDocumentExtraction,
    fetchModelProfiles,
    uploadOriginal,
    uploadPage: uploadPageImage,
    uploadXobject: (documentId, image) => uploadXobjectBitmap(documentId, image),
    onDocumentsChanged,
    ...overrides,
  };
}
