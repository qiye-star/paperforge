// @vitest-environment happy-dom
/**
 * `useShellSession().onSwitchTenant`——不止测独立导出的 `resetSessionQueryCache`（那份在
 * `useShellSession.test.ts` 里），这里要证明**挂载中的观察者**真的会重新拉取、不再显示旧租户的
 * 数据（final-review 残留轮，item 8：`queryClient.clear()` 不通知观察者，必须换成
 * `resetQueries()`）。
 *
 * 这个包平时不引入 `react-dom`（`packages/api-client/CLAUDE.md`「没有 react-dom/
 * @testing-library/react」的先例）——这里是唯一例外：场景本身要求"一个挂载着的 `useQuery`
 * 观察者"，绕不开真渲染。`setSession`/`__resetSessionForTests` 只在包内部可见（`auth/index.ts`
 * 没有公开导出），所以这个测试必须放在 `packages/api-client` 里，用相对路径导入。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, createElement, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClientProvider, useQuery, type QueryClient } from "@tanstack/react-query";

import { createQueryClient } from "./queryClient";
import { __resetSessionForTests, setSession } from "../auth/session";
import { useShellSession } from "./useShellSession";

/** `useTeacherMode()`（`useShellSession` 内部会调）打到 `/tenant/settings`——给个无关紧要的 200，
 *  不关心它，只是不让真 `fetch` 报错炸掉测试。 */
function stubIrrelevantFetch(): void {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => new Response(JSON.stringify({ teacherMode: "personal" }), {
      status: 200,
      headers: { "content-type": "application/json" },
    })),
  );
}

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((settle) => {
    resolve = settle;
  });
  return { promise, resolve };
}

let container: HTMLDivElement;
let root: Root;
let onSwitchTenant: ((tenantId: string) => void) | null = null;
let observedData: unknown;
let bankFetch: ReturnType<typeof vi.fn>;

function Probe(): null {
  const session = useShellSession();
  onSwitchTenant = session.onSwitchTenant;
  const bank = useQuery({ queryKey: ["bank", "overview", { probe: true }], queryFn: () => bankFetch() });
  observedData = bank.data;
  return null;
}

function harness(client: QueryClient): ReactElement {
  return createElement(QueryClientProvider, { client }, createElement(Probe));
}

/** 真定时器轮询，不猜微任务轮数（照 `BankPage.test.tsx` 的 `waitFor` 先例）。 */
async function waitFor(predicate: () => boolean, label: string): Promise<void> {
  for (let attempt = 0; attempt < 80; attempt += 1) {
    if (predicate()) return;
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 5));
    });
  }
  throw new Error(`等待超时：${label}`);
}

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  stubIrrelevantFetch();
  __resetSessionForTests();
  setSession("teacher", {
    accessToken: "token-a",
    expiresIn: 3600,
    user: { id: "u-1", displayName: "老师", email: null, pool: "business" },
    tenants: [
      { tenantId: "tenant-a", tenantName: "A 校", role: "teacher" },
      { tenantId: "tenant-b", tenantName: "B 校", role: "teacher" },
    ],
  });
  observedData = undefined;
  onSwitchTenant = null;
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => {
    root.unmount();
  });
  container.remove();
  __resetSessionForTests();
  vi.unstubAllGlobals();
});

describe("useShellSession().onSwitchTenant", () => {
  it("切换租户：挂载中的题库 query 立刻不再显示旧租户的数据，并重新发起请求拿到新租户的数据（残留轮 item 8）", async () => {
    const client = createQueryClient();
    const secondCall = deferred<string>();
    let calls = 0;
    bankFetch = vi.fn(() => {
      calls += 1;
      return calls === 1 ? Promise.resolve("A 校的题库数据") : secondCall.promise;
    });

    await act(async () => {
      root.render(harness(client));
    });
    await waitFor(() => observedData === "A 校的题库数据", "初次挂载拿到 A 校的数据");
    expect(bankFetch).toHaveBeenCalledTimes(1);

    await act(async () => {
      onSwitchTenant?.("tenant-b");
    });

    // 已经重新发起了请求（观察者是「活跃」的——resetQueries 默认会 refetch 活跃 query），
    // 且旧租户的数据已经不在了（不是 clear() 之前那种"停留在屏幕上直到别的事件恰好触发重新请求"）。
    await waitFor(() => bankFetch.mock.calls.length >= 2, "切换后重新发起请求");
    expect(observedData).toBeUndefined();

    await act(async () => {
      secondCall.resolve("B 校的题库数据");
    });
    await waitFor(() => observedData === "B 校的题库数据", "拿到 B 校的新数据");
  });
});
