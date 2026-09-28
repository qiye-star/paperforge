// 学生端作答草稿的纯操作（docs/rebuild/13 §4.5）：只发生变化的题目（配合自动保存只提交
// 增量）、单选/多选的选项切换。

export type DraftAnswer = { questionId: string; choiceKeys?: string[]; text?: string };

/** 按集合比较，顺序无关——学生勾选/取消勾选的先后顺序不应该被当成"改动"。 */
function choiceKeysEqual(a: string[] | undefined, b: string[] | undefined): boolean {
  const ak = a ?? [];
  const bk = b ?? [];
  if (ak.length !== bk.length) return false;
  const aSorted = [...ak].sort();
  const bSorted = [...bk].sort();
  for (let i = 0; i < aSorted.length; i += 1) {
    if (aSorted[i] !== bSorted[i]) return false;
  }
  return true;
}

function draftEquals(a: DraftAnswer, b: DraftAnswer): boolean {
  return (a.text ?? "") === (b.text ?? "") && choiceKeysEqual(a.choiceKeys, b.choiceKeys);
}

/**
 * 对比上次保存过的草稿与当前草稿，只返回内容变了的题目（`saved` 里没有的算变了）。
 * 顺序照 `current` 的迭代顺序。
 */
export function diffDrafts(saved: Map<string, DraftAnswer>, current: Map<string, DraftAnswer>): DraftAnswer[] {
  const changed: DraftAnswer[] = [];
  for (const [questionId, draft] of current) {
    const prev = saved.get(questionId);
    if (!prev || !draftEquals(prev, draft)) {
      changed.push(draft);
    }
  }
  return changed;
}

/**
 * 单选/多选的选项切换：单选总是互斥（选中即替换为 `[key]`，再点同一个也不会取消选中——
 * 客观题不允许留白重选变成漏答）；多选是加入/移除，并始终按字母排序，保证草稿的
 * `choiceKeys` 顺序稳定、可直接与标准答案比较。
 */
export function toggleChoice(type: "single" | "multiple", keys: string[], key: string): string[] {
  if (type === "single") {
    return [key];
  }
  const next = keys.includes(key) ? keys.filter((k) => k !== key) : [...keys, key];
  return next.slice().sort();
}
