/**
 * `features/upload` 的公开入口——T12 上传工作台从这里取用 T11 落地的东西：
 *
 * - `lib/checksum.ts`：`sha256Hex(bytes|Blob)`。整份文件与每一张 XObject 位图都各算一次，
 *   内容寻址（页图票据、xobject key 模板）全靠它。
 * - `lib/uploadTicket.ts`：三个用途（original/page/xobject）的票据请求与直传执行器——
 *   对 `@jianti/api-client` 的 `requestUploadTicket`/`submitToTicket` 的薄封装，不重造。
 * - `hooks/usePdfPageRenderer.ts`：pdf.js 渲染循环（scale 1.65 / JPEG 0.9），以及那条
 *   "在 toBlob 回调里立刻释放 canvas"的内存纪律。
 * - `hooks/buildPageArtifacts.ts`：单页路径 A 产物（文字层 / 图片候选 / XObject 位图）。
 * - `hooks/buildTextParseResult.ts`：文档级装配器，产出 `documents.text_parse_result`。
 */

export { sha256Hex, type Sha256Input } from "./lib/checksum";
export {
  extensionForContentType,
  ORIGINAL_CONTENT_TYPE,
  requestOriginalTicket,
  requestPageTicket,
  requestXobjectTicket,
  uploadOriginal,
  uploadPageImage,
  uploadXobjectImage,
  xobjectKey,
  type ImageContentType,
  type OriginalTicketParams,
  type PageTicketParams,
  type UploadedPage,
  type XobjectImage,
  type XobjectTicketParams,
} from "./lib/uploadTicket";
export {
  JPEG_QUALITY,
  RENDER_SCALE,
  renderPdfPages,
  usePdfPageRenderer,
  type PageSink,
  type PdfDocumentLike,
  type PdfPageRenderer,
  type PdfPageRenderTarget,
  type PdfRenderTaskLike,
  type PdfViewportLike,
  type RenderCanvasLike,
  type RenderPdfOptions,
  type RenderedPage,
} from "./hooks/usePdfPageRenderer";
export {
  buildPageArtifacts,
  encodePdfBitmap,
  type BitmapEncoder,
  type BuildPageArtifactsOptions,
  type EncodedXobject,
  type PageArtifacts,
  type PdfBitmapLike,
  type PdfObjectStoreLike,
  type PdfOperatorListLike,
  type PdfPageLike,
  type PdfTextContentLike,
  type XobjectArtifact,
} from "./hooks/buildPageArtifacts";
export {
  assembleDocumentText,
  buildTextParseResult,
  type AssembledDocumentText,
  type TextParseResult,
  type TextParseResultDiagnostic,
  type TextParseResultImage,
  type TextParseResultLooseImage,
  type TextParseResultMaterial,
  type TextParseResultNeighbor,
  type TextParseResultOption,
  type TextParseResultQuestion,
  type TextParseResultSection,
  type TextParseResultSpan,
} from "./hooks/buildTextParseResult";
// ── T12 上传编排 ─────────────────────────────────────────────
export {
  confirmPageUpload,
  createUploadPipelineDeps,
  openPdfDocument,
  uploadXobjectBitmap,
  type ConfirmPageUploadRequest,
  type ConfirmPageUploadResult,
  type CreateUploadPipelineDepsOptions,
} from "./lib/pipelineIo";
export {
  pageContentLockedMessage,
  runFilePipeline,
  toPipelineError,
  type DocumentMetadataInput,
  type FilePipelineDeps,
  type FilePipelineResult,
  type FilePipelineStatus,
  type FileProgress,
  type FileSource,
  type PipelineError,
  type PipelinePdfDocument,
  type PipelinePdfPage,
  type PipelineStage,
  type RunFilePipelineInput,
  type XobjectHealth,
} from "./lib/runFilePipeline";
export {
  ANSWER_IMPORT_BATCH_SIZE,
  ANSWER_JPEG_QUALITY,
  ANSWER_MAX_BYTES,
  ANSWER_MAX_PAGES,
  ANSWER_RENDER_SCALE,
  ANSWER_TOO_MANY_PAGES_MESSAGE,
  answerFileTooLargeMessage,
  chunkPageNumbers,
  createAnswerImportPipelineDeps,
  runAnswerImportPipeline,
  type AnswerImportPipelineDeps,
  type AnswerImportPipelineResult,
  type AnswerImportPipelineStatus,
  type AnswerImportStats,
  type RunAnswerImportPipelineInput,
} from "./lib/runAnswerImportPipeline";
export {
  runUploadBatch,
  useUploadOrchestration,
  type UploadBatch,
  type UploadBatchOptions,
  type UploadOrchestration,
  type UploadOrchestrationOptions,
  type UploadRunOptions,
} from "./hooks/useUploadOrchestration";
export {
  detectSelectionPairs,
  usePairDetection,
  type PairDetection,
} from "./hooks/usePairDetection";
export {
  useAnswerImportOrchestration,
  type AnswerImportOrchestration,
  type AnswerImportOrchestrationOptions,
  type AnswerImportRunOptions,
} from "./hooks/useAnswerImportOrchestration";

// ── T13 上传 UI 与路由接线 ────────────────────────────────────
export { UploadPage } from "./UploadPage";
export { UploadDropzone } from "./components/UploadDropzone";
export { SourceMetaPanel } from "./components/SourceMetaPanel";
export { ModelSelectPanel } from "./components/ModelSelectPanel";
export { ConcurrencyPanel } from "./components/ConcurrencyPanel";
export {
  PairDetectionPrompt,
  PAIR_CHOICE_OPTIONS,
  DEFAULT_PAIR_CHOICE,
} from "./components/PairDetectionPrompt";
export { QueueView } from "./components/QueueView";
export { UploadTaskRow, describeTask, type QueueTask, type TaskRowState } from "./components/UploadTaskRow";
export { AnswerImportDialog } from "./components/AnswerImportDialog";
export {
  applyPairChoice,
  resolveResumedDocumentId,
  type PairChoice,
} from "./lib/fileSelection";
export {
  flattenReviewQuestions,
  filterQuestionOptions,
  MAX_QUESTION_OPTIONS,
  useAnswerQuestionOptions,
  type AnswerQuestionOption,
} from "./lib/answerImportQuestions";
