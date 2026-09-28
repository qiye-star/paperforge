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
 *
 * 09c §6.6：行的外观改成表格行——`StatusMark`｜名称 + 下行（类型小标签 · N 页 · 时间 上传）｜状态词 + 说明
 * （进度条或提示）｜操作。状态词、说明、按钮文字与顺序全部原样；标记与颜色由 `lib/taskMarks.ts` 决定，
 * 「查看审核」挪进操作列（待审核行是描边按钮，其余是文字按钮）。
 */
import type { components } from "@jianti/api-client";
import { AnimatedItem, CONTENT_KIND_HUE, CONTENT_KIND_LABEL, hueClass, StatusMark } from "@jianti/ui";
import { useEffect, useState } from "react";
import { Link } from "react-router";

import { duplicateContentDetail, duplicateNameDetail, formatUploadTime } from "../lib/duplicateDocument";
import { markForTask } from "../lib/taskMarks";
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
  /** 上传时间（服务端行的 `createdAt`；本地行没有）。 */
  createdAt?: string | null;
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

/** 识题进度快照（`qk.documentProgress(id)` 缓存里读出来的），只有服务端 `extracting` 行会有。 */
export interface ServerProgress {
  done: number;
  total: number;
}

interface UploadTaskRowProps {
  task: QueueTask;
  /** 在列表里的位置——首次错峰出现的延迟（`AnimatedItem`）。 */
  index?: number;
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
  /** 服务端 `extracting` 行的识题进度（09c §6.6）：有 → 确定进度 +「已识别 x / y 题」；没有 → 不定进度条。 */
  serverProgress?: ServerProgress | null;
}

type BarValue = ServerProgress | "indeterminate";

/** 09c §6.6 的进度条。宽度用 `scaleX`（规则 1：只动 transform），不定进度只有循环的 transform 动画。 */
function ProgressBar({ value }: { value: BarValue }) {
  if (value === "indeterminate") {
    return (
      <div className="upload-task-bar indet" role="progressbar" aria-valuemin={0}>
        <i />
      </div>
    );
  }
  const ratio = value.total > 0 ? Math.min(1, Math.max(0, value.done / value.total)) : 0;
  return (
    <div className="upload-task-bar" role="progressbar" aria-valuemin={0} aria-valuemax={value.total} aria-valuenow={value.done}>
      <i style={{ transform: `scaleX(${ratio})` }} />
    </div>
  );
}

/** 本机「渲染页面 / 上传页面」按页数；服务端识题中按快照（没有快照就是不定进度）；其余没有进度条。 */
function progressOf(task: QueueTask, serverProgress: ServerProgress | null): BarValue | null {
  const { progress } = task;
  if (progress && (progress.stage === "rendering" || progress.stage === "uploading_page")) {
    return progress.pageNumber && progress.pageCount ? { done: progress.pageNumber, total: progress.pageCount } : "indeterminate";
  }
  if (!task.result && !progress && task.serverStatus === "extracting") return serverProgress ?? "indeterminate";
  return null;
}

/** 行轻闪（09c §6.6）：状态标记换了形，整行底色从 --primary-soft 淡回；1.4s 后去掉 flash 类。 */
const FLASH_MS = 1400;

function useFlashOnChange(value: string): boolean {
  const [seen, setSeen] = useState(value);
  const [flash, setFlash] = useState(false);
  if (seen !== value) {
    // 渲染期同步修正状态（与 StatusMark 同一写法）：第一次渲染不闪，之后每次变化闪一次。
    setSeen(value);
    setFlash(true);
  }
  useEffect(() => {
    if (!flash) return;
    // AnimatedItem 不透传 onAnimationEnd（motion 的类型冲突，见 @jianti/ui），所以按动画时长计时去掉。
    const timer = window.setTimeout(() => setFlash(false), FLASH_MS);
    return () => window.clearTimeout(timer);
  }, [flash, seen]);
  return flash;
}

export function UploadTaskRow({
  task,
  index = 0,
  highlighted = false,
  onRetry,
  retryDisabled = false,
  onImportAnswers,
  onAllowDuplicate,
  onUseExisting,
  useExistingPending = false,
  useExistingError = null,
  serverProgress = null,
}: UploadTaskRowProps) {
  const baseView = describeTask(task);
  // 有识题快照时，说明换成「已识别 x / y 题」；否则保留 SERVER_STATUS_VIEW.extracting.detail 原文。
  const view =
    serverProgress && !task.result && !task.progress && task.serverStatus === "extracting"
      ? { ...baseView, detail: `已识别 ${serverProgress.done} / ${serverProgress.total} 题` }
      : baseView;
  const mark = markForTask(task, view);
  const flash = useFlashOnChange(mark.kind);
  const classes = ["upload-task", STATE_CLASS[view.state], highlighted ? "is-resumed" : "", flash ? "flash" : ""]
    .filter(Boolean)
    .join(" ");

  const canImportAnswers =
    Boolean(onImportAnswers) && Boolean(task.documentId) && task.contentKind === "questions_only";
  const duplicate = view.duplicate ?? null;
  const existingAction = duplicate?.useExisting ?? null;
  const kind = task.contentKind ?? null;
  const pages = task.pageCount ?? task.result?.pageCount ?? task.progress?.pageCount ?? null;
  const uploaded = formatUploadTime(task.createdAt);
  const progress = progressOf(task, serverProgress);

  return (
    <AnimatedItem as="li" index={index} className={classes} aria-current={highlighted ? "true" : undefined}>
      <StatusMark kind={mark.kind} label={mark.label} />
      <div className="upload-task-body">
        <strong title={task.fileName}>{task.fileName}</strong>
        <small className="upload-task-sub">
          {kind ? <span className={`upload-task-kind ${hueClass(CONTENT_KIND_HUE[kind])}`}>{CONTENT_KIND_LABEL[kind]}</span> : null}
          {pages ? <span>{pages} 页</span> : null}
          {uploaded ? <span>{uploaded} 上传</span> : null}
        </small>
      </div>
      <div className="upload-task-status">
        <small>
          <span className={`upload-task-state ${view.state} tone-${mark.tone}`}>{view.label}</span>
          {view.detail ? <span className="upload-task-detail">{view.detail}</span> : null}
        </small>
        {progress ? <ProgressBar value={progress} /> : null}
        {view.note ? <em className="upload-task-note">{view.note}</em> : null}
        {useExistingError && existingAction ? (
          <em className="upload-task-note upload-task-action-error" role="alert">
            「用已有的」没有完成：{useExistingError}
          </em>
        ) : null}
      </div>
      <div className="upload-task-actions">
        {duplicate?.viewExistingId ? (
          <Link className="btn btn-sm upload-task-existing" to={`/documents/${duplicate.viewExistingId}/review`}>
            查看已有的
          </Link>
        ) : null}
        {existingAction && onUseExisting ? (
          <button
            type="button"
            className="btn btn-sm upload-task-use-existing"
            disabled={useExistingPending}
            onClick={() => onUseExisting({ fileName: task.fileName, ...existingAction })}
          >
            {useExistingPending ? "处理中…" : "用已有的"}
          </button>
        ) : null}
        {duplicate?.allowDuplicateLabel && onAllowDuplicate ? (
          <button
            type="button"
            className="btn btn-sm upload-task-force"
            disabled={retryDisabled || useExistingPending}
            onClick={() => onAllowDuplicate(task.fileName)}
          >
            {duplicate.allowDuplicateLabel}
          </button>
        ) : null}
        {view.retryable && onRetry ? (
          <button
            type="button"
            className="btn btn-sm upload-task-retry"
            disabled={retryDisabled}
            onClick={() => onRetry(task.fileName)}
          >
            重试
          </button>
        ) : null}
        {canImportAnswers && task.documentId ? (
          <button
            type="button"
            className="btn btn-sm upload-task-import"
            onClick={() => onImportAnswers?.(task.documentId as string)}
          >
            导入答案
          </button>
        ) : null}
        {task.documentId && !duplicate ? (
          <Link
            className={mark.kind === "attention" ? "btn btn-sm upload-task-review" : "linkish upload-task-review"}
            to={`/documents/${task.documentId}/review`}
          >
            查看审核
          </Link>
        ) : null}
      </div>
    </AnimatedItem>
  );
}
