/**
 * 队列视图——同时显示**当前批次**（本地流水线的结果与进度）与**服务端已持久化的文档**
 * （`GET /documents`，`QueueView` 靠它做到"刷新页面后仍在处理的文档还看得见"）。
 *
 * 去重规则：服务端列表里已经出现在本地批次中的文档（按 `documentId` 比）不再重复渲染——
 * 本地行有更精确的进度信息，服务端行只是刷新后的兜底视图。
 *
 * `highlightDocumentId` 是 `?resume=:documentId` 命中时的目标（docs/plan/10 裁定 #10）：
 * 命中的那一行加高亮。未命中时页面根本不传值（见 `resolveResumedDocumentId`），所以这里
 * 不需要"找不到"的分支。
 *
 * ## 队列暂停 / 继续
 *
 * 控件挂在**队列正在被看的地方**（docs/rebuild/10 §1.4：暂停是为了让教师能腾出资源处理别的
 * 事，所以它必须和队列状态同屏）。`paused` 是 `GET /queue` 的权威值（`queueOverview.data.paused`，
 * `/queue/events` 的 snapshot 会把它刷新），本组件自己不持有开关状态——点了按钮就发请求，
 * 按钮的进行中/失败态由 `pausePending`/`resumePending`/`error` 三个 prop 描述（错误像并发面板
 * 那样行内呈现，不是 toast）。
 */
import type { DocumentListItem } from "@jianti/api-client";
import { Pause, Play } from "lucide-react";
import { useState } from "react";

import { UploadTaskRow, type QueueTask, type UseExistingTarget } from "./UploadTaskRow";

interface QueueViewProps {
  tasks: readonly QueueTask[];
  serverDocuments: readonly DocumentListItem[];
  serverLoading?: boolean;
  highlightDocumentId?: string | null;
  onRetry?: (fileName: string) => void;
  retryDisabled?: boolean;
  onImportAnswers?: (documentId: string) => void;
  /** 查重三态的「仍然上传」/「仍然识别」（docs/rebuild/10f §2.3）——只有本地批次行有。 */
  onAllowDuplicate?: (fileName: string) => void;
  /** 查重的「用已有的」。 */
  onUseExisting?: (target: UseExistingTarget) => void;
  /** 正在执行「用已有的」的那一行（文件名）。 */
  useExistingPendingFileName?: string | null;
  /** 「用已有的」失败：哪一行 + 中文说明。 */
  useExistingError?: { fileName: string; message: string } | null;
  /** 队列是否已暂停（`GET /queue` 的权威值）。 */
  paused?: boolean;
  /** 暂停原因（`pauseReason`，可为空）。 */
  pauseReason?: string | null;
  onPause?: () => void;
  onResume?: () => void;
  /** 暂停 / 继续请求进行中——禁用对应按钮。 */
  pausePending?: boolean;
  resumePending?: boolean;
  /** 暂停/继续失败的中文说明（`ApiError.message`）；非空时行内呈现。 */
  error?: string | null;
  /** 整个队列控件是否禁用（比如没有队列总览可读时）。 */
  controlsDisabled?: boolean;
}

/**
 * 「已保存的文档」的页签（docs/rebuild/09b 第七节，画布 `J-Home`）：只在客户端按状态筛，默认「全部」。
 * 「失败」只在有失败文档时出现。
 */
type DocumentTab = "all" | "reviewing" | "working" | "complete" | "failed";
const DOCUMENT_TABS: ReadonlyArray<{ value: DocumentTab; label: string }> = [
  { value: "all", label: "全部" },
  { value: "reviewing", label: "待审核" },
  { value: "working", label: "识题中" },
  { value: "complete", label: "已入库" },
  { value: "failed", label: "失败" },
];
function tabOf(status: DocumentListItem["status"]): Exclude<DocumentTab, "all"> {
  if (status === "reviewing" || status === "complete" || status === "failed") return status;
  return "working"; // uploading / extracting
}

/** 服务端文档 → 队列行。纯映射，测试可以直接构造 `serverDocuments` fixture。 */
function serverTask(document: DocumentListItem): QueueTask {
  return {
    key: document.id,
    fileName: document.name,
    documentId: document.id,
    result: null,
    progress: null,
    serverStatus: document.status,
    contentKind: document.contentKind,
    pageCount: document.pageCount,
  };
}

export function QueueView({
  tasks,
  serverDocuments,
  serverLoading = false,
  highlightDocumentId = null,
  onRetry,
  retryDisabled = false,
  onImportAnswers,
  onAllowDuplicate,
  onUseExisting,
  useExistingPendingFileName = null,
  useExistingError = null,
  paused = false,
  pauseReason = null,
  onPause,
  onResume,
  pausePending = false,
  resumePending = false,
  error = null,
  controlsDisabled = false,
}: QueueViewProps) {
  const localDocumentIds = new Set(
    tasks.map((task) => task.documentId).filter((id): id is string => Boolean(id)),
  );
  const serverRows = serverDocuments
    .filter((document) => !localDocumentIds.has(document.id))
    .map(serverTask);

  const isEmpty = tasks.length === 0 && serverRows.length === 0;
  const [documentTab, setDocumentTab] = useState<DocumentTab>("all");
  const tabCounts = new Map<DocumentTab, number>([["all", serverRows.length]]);
  for (const row of serverRows) {
    const tab = row.serverStatus ? tabOf(row.serverStatus) : "working";
    tabCounts.set(tab, (tabCounts.get(tab) ?? 0) + 1);
  }
  const visibleTabs = DOCUMENT_TABS.filter((tab) => tab.value !== "failed" || (tabCounts.get("failed") ?? 0) > 0);
  const activeTab = visibleTabs.some((tab) => tab.value === documentTab) ? documentTab : "all";
  const shownServerRows =
    activeTab === "all" ? serverRows : serverRows.filter((row) => (row.serverStatus ? tabOf(row.serverStatus) : "working") === activeTab);

  return (
    <div className="upload-queue">
      {onPause || onResume ? (
        <div className="queue-controls" data-queue-controls>
          <div className="queue-controls-copy">
            <strong>{paused ? "队列已暂停" : "队列运行中"}</strong>
            <small>
              {paused
                ? pauseReason
                  ? `暂停原因：${pauseReason}`
                  : "暂停期间不再取新任务，进行中的任务会走完。"
                : "暂停后不再取新任务；识别结果与题目都不会丢。"}
            </small>
          </div>
          <button
            type="button"
            className={paused ? "btn" : "btn btn-danger"}
            data-queue-pause
            disabled={controlsDisabled || paused || pausePending || resumePending}
            onClick={onPause}
          >
            <Pause size={13} /> {pausePending ? "暂停中…" : "暂停队列"}
          </button>
          <button
            type="button"
            className="btn"
            data-queue-resume
            disabled={controlsDisabled || !paused || pausePending || resumePending}
            onClick={onResume}
          >
            <Play size={13} /> {resumePending ? "继续中…" : "继续队列"}
          </button>
          {error ? (
            <p className="error" role="alert">
              队列操作失败：{error}
            </p>
          ) : null}
        </div>
      ) : null}

      {tasks.length > 0 ? (
        <section aria-label="当前批次">
          <div className="section-title">
            <h2>当前批次</h2>
            <p>{tasks.length} 个文件</p>
          </div>
          <ul className="upload-task-list">
            {tasks.map((task) => (
              <UploadTaskRow
                key={task.key}
                task={task}
                highlighted={Boolean(highlightDocumentId) && task.documentId === highlightDocumentId}
                onRetry={onRetry}
                retryDisabled={retryDisabled}
                onImportAnswers={onImportAnswers}
                onAllowDuplicate={onAllowDuplicate}
                onUseExisting={onUseExisting}
                useExistingPending={useExistingPendingFileName === task.fileName}
                useExistingError={
                  useExistingError?.fileName === task.fileName ? useExistingError.message : null
                }
              />
            ))}
          </ul>
        </section>
      ) : null}

      {serverRows.length > 0 || serverLoading ? (
        <section aria-label="已保存的文档">
          <div className="section-title">
            <h2>已保存的文档</h2>
            <p>{serverLoading ? "读取中…" : `${serverRows.length} 份`}</p>
          </div>
          {serverRows.length > 0 ? (
            <div className="upload-doc-tabs" role="group" aria-label="按状态筛选文档">
              {visibleTabs.map((tab) => (
                <button
                  type="button"
                  key={tab.value}
                  className={`upload-doc-tab${activeTab === tab.value ? " active" : ""}${tab.value === "reviewing" ? " attention" : ""}`}
                  aria-pressed={activeTab === tab.value}
                  data-doc-tab={tab.value}
                  onClick={() => setDocumentTab(tab.value)}
                >
                  {tab.label}
                  <span className="upload-doc-tab-count">{tabCounts.get(tab.value) ?? 0}</span>
                </button>
              ))}
            </div>
          ) : null}
          <ul className="upload-task-list">
            {shownServerRows.map((task) => (
              <UploadTaskRow
                key={task.key}
                task={task}
                highlighted={Boolean(highlightDocumentId) && task.documentId === highlightDocumentId}
                onImportAnswers={onImportAnswers}
              />
            ))}
          </ul>
        </section>
      ) : null}

      {isEmpty && !serverLoading ? (
        <p className="upload-queue-empty">还没有上传记录。拖入 PDF 开始第一份试卷。</p>
      ) : null}
    </div>
  );
}
