/**
 * 文档级识题 SSE 事件 → 状态条旁边的一行人话（docs/rebuild/10 验收「SSE 实时显示阶段
 * （连接中 / 接收中 / 收尾中）」）。
 *
 * 标签表对齐后端**真实写出**的取值，不是想象中的流水线阶段：
 *
 * - `phase`：`document_jobs.stream_phase`——建任务时 `queued`，模型开始吐题后 `receiving`
 *   （`jianti_domains/ingestion/service.py` 的 `write_progress`/`write_stream_meta`），整卷解析完
 *   `finalizing`，结束时 `complete`/`error`/`retry_wait`，队列维护写 `paused`/`failed`。
 * - `status`：`DocumentJobStatus`（`jianti_domains/enums.py`）。
 *
 * 未知取值原样回显，不吞掉后端新加的值。纯函数、不抛异常：畸形帧返回空串直接忽略——实时流里
 * 的一个坏帧不该让整个审核台崩掉。
 */
import type { DocumentEventName } from "@jianti/api-client";

/** `stream_phase` 的中文标签。`queued` 在作业已被 worker 领走时显示为「连接中」，见 `phaseLabel`。 */
export const PHASE_LABELS: Record<string, string> = {
  queued: "排队中",
  receiving: "接收中",
  finalizing: "收尾中",
  // docs/rebuild/10d §四：识题流跑完、终态对账之前的学科判定 + 标签分类。
  classifying: "识别学科与标签",
  complete: "识别完成",
  retry_wait: "等待自动重试",
  error: "识别出错",
  paused: "已暂停",
  failed: "识别失败",
};

/** 作业级 `status`（`DocumentJobStatus`）的中文标签。 */
export const JOB_STATUS_LABELS: Record<string, string> = {
  queued: "排队中",
  processing: "识别中",
  retry_wait: "等待自动重试",
  paused: "已暂停",
  complete: "识别完成",
  failed: "识别失败",
};

function readString(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

function readNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

/**
 * 作业已被 worker 领走（`processing`）但模型还没吐出第一题时，`stream_phase` 仍是建任务时写的
 * `queued`——这段时间是在等模型连接/首包，对教师来说是「连接中」而不是「排队中」。
 */
function phaseLabel(phase: string, jobStatus: string | null): string {
  if (phase === "queued" && jobStatus === "processing") return "连接中";
  return PHASE_LABELS[phase] ?? phase;
}

function withDetail(label: string, detail: string | null, percent: number | null): string {
  const head = percent === null ? `进度：${label}` : `进度：${label} ${percent}%`;
  return detail ? `${head} · ${detail}` : head;
}

/**
 * `snapshot`（形状即 `DocumentProgress`，camelCase）只在作业仍在进行时出提示：已完成/已失败的
 * 文档打开审核台时不该挂一条「识别完成」的假实时消息。
 */
function formatSnapshot(event: Record<string, unknown>): string {
  const jobStatus = readString(event.jobStatus);
  if (jobStatus !== "queued" && jobStatus !== "processing" && jobStatus !== "retry_wait" && jobStatus !== "paused") {
    return "";
  }
  const phase = readString(event.phase);
  const label = phase ? phaseLabel(phase, jobStatus) : (JOB_STATUS_LABELS[jobStatus] ?? jobStatus);
  // 题量还没定（模型没吐 meta）时 `percent` 恒为 0，挂一个「0%」只会让人以为卡住了。
  const percent = readNumber(event.questionTotal) === null ? null : readNumber(event.percent);
  return withDetail(label, readString(event.message), percent);
}

export function formatDocumentEvent(name: DocumentEventName, data: string): string {
  let event: Record<string, unknown> = {};
  try {
    const parsed: unknown = JSON.parse(data);
    if (parsed && typeof parsed === "object") event = parsed as Record<string, unknown>;
  } catch {
    return "";
  }

  if (name === "snapshot") return formatSnapshot(event);
  if (name === "done") return "识别完成，正在刷新审核结果…";

  // 以下是 `ProgressEvent` 的 snake_case JSON（`jianti_adapters/queue/events.py`）。
  const phase = readString(event.phase);
  const message = readString(event.message);
  const status = readString(event.status);
  if (name === "phase") {
    const label = phase ? phaseLabel(phase, status) : "识别中";
    return withDetail(label, message, readNumber(event.percent));
  }
  if (name === "question") {
    // `persist_question` 每落一道题发一次：题号 + 完成数，总题数已知时再带总数与百分比（后端
    // `progress_percent`，与快照同一公式——前端不自己算，免得两边口径不一）。
    const number = readString(event.number);
    const completed = readNumber(event.completed_count);
    const total = readNumber(event.total);
    const percent = readNumber(event.percent);
    const head = number ? `第 ${number} 题 ✓` : "新题目 ✓";
    if (completed !== null && total !== null) {
      return percent === null ? `${head} · ${completed}/${total}` : `${head} · ${completed}/${total}（${percent}%）`;
    }
    return completed === null ? head : `${head} · 已识别 ${completed} 题`;
  }
  // job：作业级事件（重试、失败、暂停），教师最需要看到的是"为什么又没成"。
  const attempt = readNumber(event.attempt);
  const failure = readString(event.last_error);
  const parts = [status ? (JOB_STATUS_LABELS[status] ?? `作业状态 ${status}`) : "作业状态更新"];
  if (attempt !== null && attempt > 0) parts.push(`第 ${attempt} 次尝试`);
  parts.push(failure ?? message ?? "");
  return parts.filter((part) => part.length > 0).join(" · ");
}
