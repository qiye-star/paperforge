/**
 * 上传选择的两个纯决策——配对取舍与 `?resume=` 命中判定。零 React、零 IO，可直接单测。
 *
 * 两者都只有一个真相来源：**选择的文件**（`applyPairChoice`）与**当前可见的文档 id 集合**
 * （`resolveResumedDocumentId`）。把它们从 `UploadPage` 里提出来，是因为页面组件本身要驱动
 * 一堆 Query/SSE 接线，不适合在测试里整棵渲染（见 `fileSelection.test.ts`）。
 */

import type { PairDetection } from "../hooks/usePairDetection";

/** 配对提示的三个单选（docs/rebuild/10 §1.3b 的三行文案）。 */
export type PairChoice = "answers" | "papers" | "both";

/** 规格要求的默认选项——「只导入答案卷（推荐）」。 */
export const DEFAULT_PAIR_CHOICE: PairChoice = "answers";

/**
 * 按教师的配对选择过滤待上传文件。
 *
 * 规则：配对组里只留所选角色那一份；**`unpaired` 文件无论选哪种都保留**——它们不在任何
 * 配对组里，不存在"两份重复"的问题，丢弃它们等于静默吞文件。`both` 或没有配对组时原样返回。
 */
export function applyPairChoice<T extends { name: string }>(
  files: readonly T[],
  detection: PairDetection,
  choice: PairChoice,
): T[] {
  if (choice === "both" || detection.groups.length === 0) return [...files];
  const keep = new Set<string>();
  for (const group of detection.groups) {
    keep.add(choice === "answers" ? group.answer : group.paper);
  }
  for (const name of detection.unpaired) keep.add(name);
  return files.filter((file) => keep.has(file.name));
}

/**
 * `?resume=:documentId` 的命中判定（docs/plan/10 契约裁定 #10）。
 *
 * 文档仍在队列视图里可见（当前批次或 `GET /documents` 列表）时返回它，供 `QueueView` 高亮；
 * 否则返回 `null`——页面就只是正常打开拖拽区，教师重新拖入修正后的 PDF，checksum 去重接管
 * 剩下的事（这正是裁定里写的两条分支，不要为"找不到"再加一层错误提示）。
 */
export function resolveResumedDocumentId(
  resumeId: string | null | undefined,
  visibleDocumentIds: ReadonlySet<string>,
): string | null {
  if (!resumeId) return null;
  return visibleDocumentIds.has(resumeId) ? resumeId : null;
}
