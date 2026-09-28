// @vitest-environment happy-dom
/**
 * `useSubmitMySubmission()` 的真渲染验证（r0 审查 Important #1：之前只测了裸 `submitMySubmission`
 * fetch 形状，没有任何用例证明成功后真的触发了 `invalidateMySubmission`）。这个包平时不引入
 * `react-dom`（`packages/api-client/CLAUDE.md`「没有 react-dom/@testing-library/react」的先例，
 * `bank.ts`/`questionBulk.ts` 等只测转发的纯函数），但 `useMutation`/`useQueryClient` 是 React
 * hook，脱离渲染调不动——`useShellSession.react.test.tsx` 已经踩过这条路，这里照它的写法
 * （`createRoot` + `act`，真 `QueryClient` + `vi.spyOn(invalidateQueries)`），不额外引入
 * `@testing-library/react`。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, createElement, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider, type UseMutationResult } from "@tanstack/react-query";

vi.mock("../auth/session", () => ({
  getAccessToken: vi.fn(() => null),
  getActiveTenantId: vi.fn(() => null),
  silentRefresh: vi.fn(async () => false),
}));

import { useSubmitMySubmission, type SubmitResult } from "./studentAssignments";
import { qk } from "./keys";

interface FetchCall {
  url: string;
  init: RequestInit;
}

function stubFetch(responseBody: unknown, status = 200) {
  const calls: FetchCall[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init: RequestInit = {}) => {
      calls.push({ url, init });
      return new Response(JSON.stringify(responseBody), {
        status,
        headers: { "content-type": "application/json" },
      });
    }),
  );
  return calls;
}

let container: HTMLDivElement;
let root: Root;
let mutation: UseMutationResult<SubmitResult, Error, string> | null = null;

function Probe(): null {
  mutation = useSubmitMySubmission();
  return null;
}

function harness(client: QueryClient): ReactElement {
  return createElement(QueryClientProvider, { client }, createElement(Probe));
}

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
  mutation = null;
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => {
    root.unmount();
  });
  container.remove();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe("useSubmitMySubmission", () => {
  it("成功后失效 qk.myAssignments() 与 qk.mySubmission(id)", async () => {
    stubFetch({ status: "grading", autoScoredCount: 2, pendingCount: 1 });
    const client = new QueryClient();
    const spy = vi.spyOn(client, "invalidateQueries");

    await act(async () => {
      root.render(harness(client));
    });
    await waitFor(() => mutation !== null, "Probe 挂载完成");

    await act(async () => {
      await mutation?.mutateAsync("sub-1");
    });

    expect(spy).toHaveBeenCalledWith({ queryKey: qk.myAssignments() });
    expect(spy).toHaveBeenCalledWith({ queryKey: qk.mySubmission("sub-1") });
  });

  it("失败时不失效任何缓存", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        new Response(
          JSON.stringify({ code: "resource_not_writable", detail: "已经交过了", extra: {} }),
          { status: 409, headers: { "content-type": "application/json" } },
        ),
      ),
    );
    const client = new QueryClient();
    const spy = vi.spyOn(client, "invalidateQueries");

    await act(async () => {
      root.render(harness(client));
    });
    await waitFor(() => mutation !== null, "Probe 挂载完成");

    await act(async () => {
      await mutation?.mutateAsync("sub-1").catch(() => undefined);
    });

    expect(spy).not.toHaveBeenCalled();
  });
});
