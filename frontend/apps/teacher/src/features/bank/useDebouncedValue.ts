/**
 * 题库检索防抖——规格 §1.3「前端检索防抖 220 ms + AbortController」的前半句（Task F0 brief §四）。
 * AbortController 那半句在调用方（发请求的 hook）里接：把 `useDebouncedValue` 的结果作为
 * `queryKey`/请求参数，配合 `http.ts` 的 abort 不重试（见 `bankFilters.ts` 同目录）。
 *
 * 普通 `useEffect + setTimeout`：值变化时新起一个定时器，`useEffect` 的 cleanup 负责清掉
 * ——不管是因为值又变了（旧定时器作废）还是组件卸载（不再需要更新）。
 */
import { useEffect, useState } from "react";

export function useDebouncedValue<T>(value: T, delayMs = 220): T {
  const [debounced, setDebounced] = useState(value);

  useEffect(() => {
    const timer = setTimeout(() => setDebounced(value), delayMs);
    return () => clearTimeout(timer);
  }, [value, delayMs]);

  return debounced;
}
