/**
 * 09c §6.6：队列行的状态标记与状态词颜色。状态词与说明仍全部来自 `describeTask` / `SERVER_STATUS_VIEW`（原样），
 * 这里只决定用哪种 StatusMark、状态词用什么颜色。朱红只给「待审核」（需要老师处理，决策 46）。
 */
import type { StatusKind } from "@jianti/ui";

import type { QueueTask, TaskRowView } from "../components/UploadTaskRow";

export type RowTone = "attention" | "success" | "notice" | "muted";

export function markForTask(task: QueueTask, view: TaskRowView): { kind: StatusKind; label: string; tone: RowTone } {
  const label = view.label;
  if (!task.result && !task.progress && task.serverStatus) {
    switch (task.serverStatus) {
      case "uploading": return { kind: "queued", label, tone: "muted" };
      case "extracting": return { kind: "running", label, tone: "muted" };
      case "reviewing": return { kind: "attention", label, tone: "attention" };
      case "complete": return { kind: "done", label, tone: "success" };
      case "failed": return { kind: "notice", label, tone: "notice" };
    }
  }
  switch (view.state) {
    case "running": return { kind: "running", label, tone: "muted" };
    case "ok": return { kind: "done", label, tone: "success" };
    case "server": return { kind: "queued", label, tone: "muted" };
    default: return { kind: "notice", label, tone: "notice" }; // deduped / duplicate / waiting / locked / failed
  }
}
