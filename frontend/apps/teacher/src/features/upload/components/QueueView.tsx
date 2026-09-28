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
 * 09c §6.3 起控件挪到页头右侧的 `QueuePopover`（页头与队列同屏，docs/rebuild/10 §1.4 的「和队列状态
 * 同屏」仍成立），本组件只管两个列表。
 *
 * ## 09c §6.6 的两个列表
 *
 * 「当前批次」「已保存的文档」各是一个 `section.section`；页签换成 `SegmentedControl`（值、计数规则原样：
 * 计数只算服务端行，「失败」为 0 时隐藏，当前页签消失时回到「全部」）。服务端列表按页签 `key` 重挂——
 * 切页签不触发「多留 1 秒」，只有页签不变、行的状态变了才多留（`useLingeringRows`）。
 */
import type { DocumentListItem } from "@jianti/api-client";
import { AnimatedList, EmptyState, SegmentedControl, SkeletonRows } from "@jianti/ui";
import { useState } from "react";

import { useLingeringRows } from "../hooks/useLingeringRows";
import { UploadTaskRow, type QueueTask, type ServerProgress, type UseExistingTarget } from "./UploadTaskRow";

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
  /** 服务端 `extracting` 行的识题进度快照（按 documentId；只读 `qk.documentProgress` 缓存，不新开 SSE）。 */
  serverProgress?: ReadonlyMap<string, ServerProgress>;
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
function rowTab(row: QueueTask): Exclude<DocumentTab, "all"> {
  return row.serverStatus ? tabOf(row.serverStatus) : "working";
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
    createdAt: document.createdAt,
  };
}

const EMPTY_PROGRESS: ReadonlyMap<string, ServerProgress> = new Map();

/** 某个页签下的服务端行。由父级按页签 `key` 重挂，所以「多留 1 秒」只对同一页签里的状态变化生效。 */
function ServerDocumentList({
  rows,
  activeTab,
  loading,
  highlightDocumentId,
  onImportAnswers,
  serverProgress,
}: {
  rows: readonly QueueTask[];
  activeTab: DocumentTab;
  loading: boolean;
  highlightDocumentId: string | null;
  onImportAnswers?: (documentId: string) => void;
  serverProgress: ReadonlyMap<string, ServerProgress>;
}) {
  const shown = useLingeringRows(rows, (row) => activeTab === "all" || rowTab(row) === activeTab, (row) => row.key);
  if (shown.length === 0) {
    return loading ? null : <EmptyState title="这一类里还没有文档" />;
  }
  return (
    <AnimatedList staggerKey={`docs-${activeTab}`} hasData={!loading} as="ul" className="upload-task-list">
      {shown.map((task, index) => (
        <UploadTaskRow
          key={task.key}
          index={index}
          task={task}
          highlighted={Boolean(highlightDocumentId) && task.documentId === highlightDocumentId}
          onImportAnswers={onImportAnswers}
          serverProgress={task.documentId ? (serverProgress.get(task.documentId) ?? null) : null}
        />
      ))}
    </AnimatedList>
  );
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
  serverProgress = EMPTY_PROGRESS,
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
    const tab = rowTab(row);
    tabCounts.set(tab, (tabCounts.get(tab) ?? 0) + 1);
  }
  const failedHidden = (tabCounts.get("failed") ?? 0) === 0;
  const activeTab = documentTab === "failed" && failedHidden ? "all" : documentTab;

  return (
    <div className="upload-queue">
      {tasks.length > 0 ? (
        <section className="section" aria-label="当前批次">
          <div className="section-head">
            <h2>
              当前批次 <small>{tasks.length} 个文件</small>
            </h2>
          </div>
          <div className="rows card">
            <AnimatedList staggerKey="batch" hasData as="ul" className="upload-task-list">
              {tasks.map((task, index) => (
                <UploadTaskRow
                  key={task.key}
                  index={index}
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
            </AnimatedList>
          </div>
        </section>
      ) : null}

      {serverRows.length > 0 || serverLoading ? (
        <section className="section" aria-label="已保存的文档">
          <div className="section-head">
            <h2>
              已保存的文档 <small>{serverLoading ? "读取中…" : `${serverRows.length} 份`}</small>
            </h2>
            {serverRows.length > 0 ? (
              <SegmentedControl
                id="doc-tabs"
                ariaLabel="按状态筛选文档"
                value={activeTab}
                onChange={setDocumentTab}
                options={DOCUMENT_TABS.map((tab) => ({
                  value: tab.value,
                  label: tab.label,
                  count: tabCounts.get(tab.value) ?? 0,
                  tone: tab.value === "reviewing" ? ("attention" as const) : undefined,
                  hidden: tab.value === "failed" && failedHidden,
                  data: { "data-doc-tab": tab.value },
                }))}
              />
            ) : null}
          </div>
          <div className="rows card">
            {serverLoading && serverRows.length === 0 ? (
              <SkeletonRows rows={4} variant="doc" label="读取中…" />
            ) : (
              <ServerDocumentList
                key={activeTab}
                rows={serverRows}
                activeTab={activeTab}
                loading={serverLoading}
                highlightDocumentId={highlightDocumentId}
                onImportAnswers={onImportAnswers}
                serverProgress={serverProgress}
              />
            )}
          </div>
        </section>
      ) : null}

      {isEmpty && !serverLoading ? (
        <div className="upload-queue-empty">
          <EmptyState title="还没有上传记录。拖入 PDF 开始第一份试卷。" />
        </div>
      ) : null}
    </div>
  );
}
