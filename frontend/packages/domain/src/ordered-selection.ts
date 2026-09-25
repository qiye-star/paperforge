export function moveOrderedItem<T>(items: T[], index: number, offset: number) {
  const target = index + offset;
  if (index < 0 || index >= items.length || target < 0 || target >= items.length) return items;
  const next = [...items];
  // 上面已经把 index/target 校验在 [0, items.length) 内——`!` 是把这份保证告诉
  // noUncheckedIndexedAccess，行为与旧版的解构交换写法完全一致。
  const temp = next[index]!;
  next[index] = next[target]!;
  next[target] = temp;
  return next;
}
