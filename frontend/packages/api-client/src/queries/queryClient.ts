import { QueryClient } from "@tanstack/react-query";

/**
 * 每个 app 的 `main.tsx` 各自调用一次，不是跨 app 共享的单例。
 * `retry: false`——`http.ts` 自己已经做过一套重试/退避，TanStack Query 层再重试一遍
 * 会把退避策略叠两层，且会绕开 `apiFetch` 里"只对幂等请求重试"这条规则。
 */
export function createQueryClient(): QueryClient {
  return new QueryClient({
    defaultOptions: {
      queries: {
        retry: false,
        staleTime: 30_000,
      },
    },
  });
}

export { QueryClientProvider } from "@tanstack/react-query";
