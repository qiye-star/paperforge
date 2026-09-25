import { useEffect } from "react";

import { SseWithPollingFallback, type SseWithPollingFallbackOptions } from "./sse";

/**
 * `SseWithPollingFallback` 的薄 React 封装：挂载时 `start()`，卸载时 `stop()`。
 * 具体资源（比如某个 document 的识题进度）的绑定见各资源自己的 hook——本阶段没有
 * 对应的后端端点，先不写那层封装（见 sse.ts 顶部说明）。
 */
export function useSseWithPollingFallback(options: SseWithPollingFallbackOptions | null): void {
  useEffect(() => {
    if (!options) return;
    const controller = new SseWithPollingFallback(options);
    controller.start();
    return () => controller.stop();
    // options 的具名字段而非整个对象引用作为依赖：调用方多半每次渲染都传一个新的字面量对象。
    // （`react-hooks/exhaustive-deps` 没有在 packages/api-client 里启用，这里没有 eslint-disable
    // 可加也不需要——见 frontend/eslint.config.mjs，该插件只挂在 apps/*/packages/ui 两处。）
  }, [options?.url, options?.pollIntervalMs, options?.maxFailuresBeforeFallback]);
}
