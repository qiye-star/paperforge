import { useEffect, useRef } from "react";

import { SseWithPollingFallback, type SseWithPollingFallbackOptions } from "./sse";

/**
 * `SseWithPollingFallback` 的薄 React 封装：挂载时 `start()`，卸载时 `stop()`。
 * 具体资源的绑定在 `queries/documentEvents.ts`（某个 document 的识题进度）与 `queries/queue.ts`
 * （租户队列总览）里，都建在这一层之上；本文件只管通用原语。
 *
 * ## 回调是"最新那次渲染"的，不是首次 start() 时捕获的（R24 修复）
 *
 * effect 只以 `url`/轮询间隔/降级阈值为依赖，所以同一 URL 下重新渲染**不会**重开连接。
 * 但调用方（尤其 10 阶段的上传/审核工作台）多半每次渲染都传一个新的内联箭头函数——若把
 * 第一次的 `onEvent`/`pollFn` 直接交给 `SseWithPollingFallback`，它们会被永久捕获在旧闭包
 * 上：里头的 state/props 永远停在挂载那一刻。这里把最新回调 latch 进 ref，事件到来时读的是
 * 最新闭包；对外的 public 签名不变。
 */
export function useSseWithPollingFallback(options: SseWithPollingFallbackOptions | null): void {
  // 每次渲染后刷新：先声明、后启动（effect 按声明顺序执行），挂载时两个 effect 看到的是同一
  // 份初始回调，之后的重渲染只更新 ref、不动连接。
  const latestCallbacks = useRef({
    onEvent: options?.onEvent,
    pollFn: options?.pollFn,
  });
  useEffect(() => {
    latestCallbacks.current = { onEvent: options?.onEvent, pollFn: options?.pollFn };
  });

  useEffect(() => {
    if (!options) return;
    const controller = new SseWithPollingFallback({
      ...options,
      onEvent: (eventName, data) => latestCallbacks.current.onEvent?.(eventName, data),
      pollFn: () => latestCallbacks.current.pollFn?.(),
    });
    controller.start();
    return () => controller.stop();
    // options 的具名字段而非整个对象引用作为依赖：调用方多半每次渲染都传一个新的字面量对象。
    // （`react-hooks/exhaustive-deps` 没有在 packages/api-client 里启用，这里没有 eslint-disable
    // 可加也不需要——见 frontend/eslint.config.mjs，该插件只挂在 apps/*/packages/ui 两处。）
  }, [options?.url, options?.pollIntervalMs, options?.maxFailuresBeforeFallback]);
}
