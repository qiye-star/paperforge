/**
 * 上传工作台的队列行累积表（`UploadPage` 的 `tasks` map）——按文件名跨批次累积本地结果与进度，
 * 所以"重试单个文件"不会把同批其余行从视图里抹掉。
 */
import type { QueueTask } from "../components/UploadTaskRow";
import type { FilePipelineResult, FileProgress } from "./runFilePipeline";

export function emptyTask(fileName: string): QueueTask {
  return { key: fileName, fileName, documentId: null, result: null, progress: null };
}

/** 把 hook 的结果并进累积的 `tasks`（无变化时返回原 map，避免多余重渲染）。 */
export function mergeResults(
  previous: Map<string, QueueTask>,
  results: ReadonlyArray<FilePipelineResult | null>,
): Map<string, QueueTask> {
  let next = previous;
  for (const result of results) {
    if (!result) continue;
    const existing = next.get(result.fileName);
    if (existing?.result === result) continue;
    if (next === previous) next = new Map(previous);
    next.set(result.fileName, {
      ...(existing ?? emptyTask(result.fileName)),
      documentId: result.documentId,
      result,
    });
  }
  return next;
}

/** 把 hook 的进度并进 `tasks`（进度先于结果到达，所以这里可能新建行）。 */
export function mergeProgress(
  previous: Map<string, QueueTask>,
  progress: Record<string, FileProgress>,
): Map<string, QueueTask> {
  let next = previous;
  for (const [fileName, update] of Object.entries(progress)) {
    const existing = next.get(fileName);
    if (existing?.progress === update) continue;
    if (next === previous) next = new Map(previous);
    next.set(fileName, { ...(existing ?? emptyTask(fileName)), progress: update });
  }
  return next;
}

/**
 * 新一轮开跑前清掉这些文件的旧结果与旧进度（保留 documentId）。`describeTask` 先看 result
 * 再看 progress——不清的话，重跑期间行会一直显示上一轮的终态，直到新结果落地。
 */
export function resetTasksForRun(
  previous: Map<string, QueueTask>,
  fileNames: readonly string[],
): Map<string, QueueTask> {
  const next = new Map(previous);
  for (const fileName of fileNames) {
    const existing = next.get(fileName);
    next.set(fileName, { ...(existing ?? emptyTask(fileName)), result: null, progress: null });
  }
  return next;
}
