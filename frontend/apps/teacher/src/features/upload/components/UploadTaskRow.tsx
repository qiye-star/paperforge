/**
 * 上传队列里的一行任务——本地流水线结果或服务端持久化文档，两种来源汇到同一个形状
 * （`QueueTask`），因为 `QueueView` 要在一个列表里同时显示"本批正在跑的"和"刷新后仍在处理
 * 的服务端文档"，不该写两套行组件。
 *
 * 状态分支全部在 `describeTask()` 这个纯函数里，`UploadTaskRow` 只负责渲染——这样
 * `QueueView.test.tsx` 断言的是渲染出来的文字/状态，而不是组件内部结构。
 *
 * `waiting_model` 与 `page_locked` 是**两个有专属文案的静止态，不是通用错误**：
 * 前者要说明"重试不必重传"（docs/rebuild/10 §1.5），后者要用 §三 那条逐字文案指向"新建试卷"。
 * 因此它们既不复用 `.error` 样式，也不落到 `failed` 分支。
 *
 * 导入查重的三态（`deduped` / `duplicate_name` / `duplicate_content`，docs/rebuild/10f §2.3 的表）同样
 * **不是失败**：各有自己的标题/说明与按钮（`TaskRowView.duplicate`），不给通用「重试」，也不显示
 * 通用的「查看审核」——`deduped` 的「查看已有的」已经指向同一处，`duplicate_content` 的
 * `documentId` 是这次上传、还没有题的那份，给它一个审核入口只会误导。
 * 「查看已有的」「用已有的」之后都是**站内导航**（`<Link>` / `useNavigate`）：access token 只在
 * 内存里，整页跳转会把会话一起清掉。
 */
import type { components } from "@jianti/api-client";
import { Link } from "react-router";

import { duplicateContentDetail, duplicateNameDetail } from "../lib/duplicateDocument";
import { pageContentLockedMessage, type FilePipelineResult, type FileProgress, type PipelineStage } from "../lib/runFilePipeline";

type DocumentStatus = components["schemas"]["DocumentStatus"];
type ContentKind = components["schemas"]["ContentKind"];

/**
 * 队列视图里的一行。`result` 有值 = 本地流水线已跑完；`serverStatus` 有值 = 来自
 * `GET /documents` 的持久化文档（页面刷新后仍在处理中的那些）。
 */
export interface QueueTask {
  /** React key。本地行用文件名（同一批内唯一），服务端行用 documentId。 */
  key: string;
  fileName: string;
  documentId: string | null;
  result: FilePipelineResult | null;
  progress: FileProgress | null;
  /** 服务端列表行的文档状态——本地行没有。 */
  serverStatus?: DocumentStatus | null;
  contentKind?: ContentKind | null;
  /** 文档总页数（服务端行有；本地行从 result/progress 取）。 */
  pageCount?: number | null;
}

/** 行的视觉分类，决定用哪种边框/底色，也决定"有没有重试按钮"。 */
export type TaskRowState =
  | "running"
  | "ok"
  | "deduped"
  | "duplicate"
  | "waiting"
  | "locked"
  | "failed"
  | "server";

/** 「用已有的」要做的两件事：删掉这次上传（`documentId`），再打开已有文档（`existingDocumentId`）。 */
export interface UseExistingTarget {
  fileName: string;
  documentId: string;
  existingDocumentId: string;
}

/**
 * 查重三态的操作（docs/rebuild/10f §2.3）——哪一项为 `null` 就不渲染那个按钮。
 * `extra` 缺了已有文档的 id 时，依赖它的按钮一并不给（宁可少一个入口，不给一个打不开的链接）。
 */
export interface DuplicateRowActions {
  /** 「查看已有的」指向的文档。 */
  viewExistingId: string | null;
  /** 「仍然上传」（同名）/「仍然识别」（同内容）：带 `allowDuplicate: true` 重跑这一个文件。 */
  allowDuplicateLabel: "仍然上传" | "仍然识别" | null;
  /** 「用已有的」（同内容）。 */
  useExisting: Omit<UseExistingTarget, "fileName"> | null;
}

export interface TaskRowView {
  state: TaskRowState;
  /** 主行文字。 */
  label: string;
  /** 次行文字（进度/说明）。 */
  detail: string;
  /** 仅 `waiting_model` / `failed` / `page_locked` 有——"重试不会重复上传"这类说明。 */
  note?: string;
  /** 是否显示重试按钮。 */
  retryable: boolean;
  /** 仅查重三态有；有值时不再显示通用的「查看审核」。 */
  duplicate?: DuplicateRowActions;
}

const STAGE_LABELS: Record<PipelineStage, string> = {
  hashing: "校验文件",
  opening: "解析 PDF",
  registering: "创建文档",
  uploading_original: "上传原卷",
  rendering: "渲染页面",
  uploading_page: "上传页面",
  checking_models: "检查模型配置",
  queueing: "入队识题",
  importing_answers: "提交答案",
  done: "完成",
};

/** 服务端文档状态 → 行状态。本地行不走这里（本地行有更精确的流水线终态）。 */
const SERVER_STATUS_VIEW: Record<DocumentStatus, TaskRowView> = {
  uploading: {
    state: "waiting",
    label: "已上传，等待入队",
    detail: "原卷与页面图已保存",
    retryable: false,
  },
  extracting: { state: "running", label: "识题中", detail: "模型正在识别题目", retryable: false },
  reviewing: { state: "ok", label: "待审核", detail: "识题完成，等待人工审核", retryable: false },
  complete: { state: "ok", label: "已完成", detail: "题目已入库", retryable: false },
  failed: { state: "failed", label: "识题失败", detail: "请在审核台查看失败原因", retryable: false },
};

function pageProgress(progress: FileProgress | null, result: FilePipelineResult | null): string {
  const pageCount = progress?.pageCount ?? result?.pageCount ?? null;
  const pageNumber = progress?.pageNumber ?? null;
  if (pageNumber && pageCount) return `第 ${pageNumber}/${pageCount} 页`;
  if (pageCount) return `共 ${pageCount} 页`;
  return "";
}

/** 把一行任务翻成"要渲染什么"——纯函数，`UploadTaskRow` 与测试共用同一份判断。 */
export function describeTask(task: QueueTask): TaskRowView {
  const { result, progress } = task;

  if (result) {
    switch (result.status) {
      case "completed":
        return {
          state: "ok",
          label: "已入队识题",
          detail: pageProgress(progress, result) || "题目识别已开始",
          retryable: false,
        };
      case "deduped":
        // ①同一个文件（checksum 命中）：`documentId` 就是已有的那份。
        return {
          state: "deduped",
          label: "该文档已上传",
          detail: "同一个文件此前已导入，未重复处理",
          retryable: false,
          duplicate: {
            viewExistingId: result.documentId,
            allowDuplicateLabel: null,
            useExisting: null,
          },
        };
      case "duplicate_name": {
        // ②同名：没建行（`documentId` 为 null）。已有那份上次没传完时没什么可"查看"的，只给「仍然上传」。
        const info = result.duplicate?.kind === "name" ? result.duplicate : null;
        const unfinished = info?.existing.status === "uploading";
        return {
          state: "duplicate",
          label: "该文档已上传",
          detail: info ? duplicateNameDetail(info) : "同名文档此前已上传",
          retryable: false,
          duplicate: {
            viewExistingId: unfinished ? null : (info?.existing.documentId ?? null),
            allowDuplicateLabel: "仍然上传",
            useExisting: null,
          },
        };
      }
      case "duplicate_content": {
        // ③同内容：`documentId` 是这次上传的（停在 uploading、还没有题），「用已有的」删的就是它。
        const info = result.duplicate?.kind === "content" ? result.duplicate : null;
        const existingDocumentId = info?.existing.documentId ?? null;
        return {
          state: "duplicate",
          label: "内容与已有文档相同",
          detail: info ? duplicateContentDetail(info) : "与已有文档内容相同",
          retryable: false,
          duplicate: {
            viewExistingId: null,
            allowDuplicateLabel: "仍然识别",
            useExisting:
              result.documentId && existingDocumentId
                ? { documentId: result.documentId, existingDocumentId }
                : null,
          },
        };
      }
      case "waiting_model":
        return {
          state: "waiting",
          label: "等待模型配置",
          detail: "原卷与页面图已保存",
          // docs/rebuild/10 §1.5：这是合法静止态——配好模型后直接重试，不用重新上传。
          note: "配好模型后点「重试」即可，不会重复上传原卷与页面图。",
          retryable: true,
        };
      case "page_locked":
        return {
          state: "locked",
          label: "页面已被保护",
          // 逐字用 §三 的服务端文案（`pageContentLockedMessage` 与后端 detail 相同，但按页码现拼）。
          detail: result.error?.message ?? pageContentLockedMessage(result.error?.pageNumber ?? 0),
          note: "重试不会重复上传已保存的页面，但这一页要用新图片覆盖，仍需新建试卷。",
          retryable: true,
        };
      case "failed":
        return {
          state: "failed",
          label: "上传失败",
          detail: result.error?.message ?? "上传失败",
          note: "重试不会重复上传已完成的部分（内容寻址去重）。",
          retryable: true,
        };
    }
  }

  if (progress) {
    return {
      state: "running",
      label: STAGE_LABELS[progress.stage],
      detail: pageProgress(progress, null) || "处理中…",
      retryable: false,
    };
  }

  if (task.serverStatus) return SERVER_STATUS_VIEW[task.serverStatus];

  return { state: "server", label: task.fileName, detail: "等待处理", retryable: false };
}

/** 行状态 → CSS 修饰类（`.upload-task` 的附加类）。 */
const STATE_CLASS: Record<TaskRowState, string> = {
  running: "working",
  ok: "done",
  deduped: "done",
  duplicate: "warning",
  waiting: "warning",
  locked: "warning",
  failed: "error",
  server: "",
};

interface UploadTaskRowProps {
  task: QueueTask;
  /** `?resume=:documentId` 命中的那一行——加高亮，不做别的。 */
  highlighted?: boolean;
  onRetry?: (fileName: string) => void;
  /** 同时管「重试」与「仍然上传 / 仍然识别」——两者都是重跑这一个文件，批次进行中都不能点。 */
  retryDisabled?: boolean;
  /** 服务端行、`content_kind = questions_only` 时给一个"导入答案"入口。 */
  onImportAnswers?: (documentId: string) => void;
  /** 「仍然上传」/「仍然识别」：带 `allowDuplicate: true` 重跑这一个文件。 */
  onAllowDuplicate?: (fileName: string) => void;
  /** 「用已有的」：删掉这次上传后打开已有文档的审核页（删除与跳转由页面做）。 */
  onUseExisting?: (target: UseExistingTarget) => void;
  /** 本行的「用已有的」正在删除——按钮置灰。 */
  useExistingPending?: boolean;
  /** 本行的「用已有的」失败了（中文说明，`ApiError.message`）。 */
  useExistingError?: string | null;
}

export function UploadTaskRow({
  task,
  highlighted = false,
  onRetry,
  retryDisabled = false,
  onImportAnswers,
  onAllowDuplicate,
  onUseExisting,
  useExistingPending = false,
  useExistingError = null,
}: UploadTaskRowProps) {
  const view = describeTask(task);
  const classes = ["upload-task", STATE_CLASS[view.state], highlighted ? "is-resumed" : ""]
    .filter(Boolean)
    .join(" ");

  const canImportAnswers =
    Boolean(onImportAnswers) && Boolean(task.documentId) && task.contentKind === "questions_only";
  const duplicate = view.duplicate ?? null;
  const existingAction = duplicate?.useExisting ?? null;

  return (
    <li className={classes} aria-current={highlighted ? "true" : undefined}>
      <span className="upload-task-icon" aria-hidden="true">
        {view.state === "failed" || view.state === "locked" ? "!" : view.state === "ok" || view.state === "deduped" ? "✓" : "·"}
      </span>
      <div className="upload-task-body">
        <strong>{task.fileName}</strong>
        <small>
          <span className={`upload-task-state ${view.state}`}>{view.label}</span>
          {view.detail ? <span className="upload-task-detail">{view.detail}</span> : null}
        </small>
        {view.note ? <em className="upload-task-note">{view.note}</em> : null}
        {useExistingError && existingAction ? (
          <em className="upload-task-note upload-task-action-error" role="alert">
            「用已有的」没有完成：{useExistingError}
          </em>
        ) : null}
      </div>
      <div className="upload-task-actions">
        {duplicate?.viewExistingId ? (
          <Link className="upload-task-existing" to={`/documents/${duplicate.viewExistingId}/review`}>
            查看已有的
          </Link>
        ) : null}
        {existingAction && onUseExisting ? (
          <button
            type="button"
            className="upload-task-use-existing"
            disabled={useExistingPending}
            onClick={() => onUseExisting({ fileName: task.fileName, ...existingAction })}
          >
            {useExistingPending ? "处理中…" : "用已有的"}
          </button>
        ) : null}
        {duplicate?.allowDuplicateLabel && onAllowDuplicate ? (
          <button
            type="button"
            className="upload-task-force"
            disabled={retryDisabled || useExistingPending}
            onClick={() => onAllowDuplicate(task.fileName)}
          >
            {duplicate.allowDuplicateLabel}
          </button>
        ) : null}
        {view.retryable && onRetry ? (
          <button
            type="button"
            className="upload-task-retry"
            disabled={retryDisabled}
            onClick={() => onRetry(task.fileName)}
          >
            重试
          </button>
        ) : null}
        {canImportAnswers && task.documentId ? (
          <button
            type="button"
            className="upload-task-import"
            onClick={() => onImportAnswers?.(task.documentId as string)}
          >
            导入答案
          </button>
        ) : null}
      </div>
      {task.documentId && !duplicate ? (
        <Link className="upload-task-review" to={`/documents/${task.documentId}/review`}>
          查看审核
        </Link>
      ) : null}
    </li>
  );
}
