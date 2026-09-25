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
 */
import type { DocumentListItem } from "@jianti/api-client";

import { UploadTaskRow, type QueueTask } from "./UploadTaskRow";

interface QueueViewProps {
  tasks: readonly QueueTask[];
  serverDocuments: readonly DocumentListItem[];
  serverLoading?: boolean;
  highlightDocumentId?: string | null;
  onRetry?: (fileName: string) => void;
  retryDisabled?: boolean;
  onImportAnswers?: (documentId: string) => void;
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
}: QueueViewProps) {
  const localDocumentIds = new Set(
    tasks.map((task) => task.documentId).filter((id): id is string => Boolean(id)),
  );
  const serverRows = serverDocuments
    .filter((document) => !localDocumentIds.has(document.id))
    .map(serverTask);

  const isEmpty = tasks.length === 0 && serverRows.length === 0;

  return (
    <div className="upload-queue">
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
          <ul className="upload-task-list">
            {serverRows.map((task) => (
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
