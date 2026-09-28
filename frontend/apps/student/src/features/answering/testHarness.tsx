/**
 * 学生端作业 / 作答页 DOM 测试的共用夹具（只给测试用）：按 `method + pathname` 路由的 `fetch` 打桩、
 * 真 `createQueryClient()` + `MemoryRouter` + `@jianti/ui` 的 `createUiMount`（UiProviders + domMax）。
 * 项目不用 testing-library：`createRoot + act` + 原生事件。
 */
import { createQueryClient } from "@jianti/api-client";
import { createUiMount, type UiMounted } from "@jianti/ui/test-utils";
import { QueryClientProvider, type QueryClient } from "@tanstack/react-query";
import { act, type ReactNode } from "react";
import { MemoryRouter, Route, Routes, useLocation } from "react-router";
import { vi } from "vitest";

export interface FetchCall {
  method: string;
  url: URL;
  body: unknown;
}

type Reply = (call: FetchCall) => Response | Promise<Response>;

export interface FetchStub {
  calls: FetchCall[];
  on: (method: string, path: string, reply: Reply) => void;
  callsTo: (method: string, path: string) => FetchCall[];
}

export function jsonResponse(body: unknown, status = 200): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: new Headers({ "content-type": "application/json" }),
    json: async () => body,
    text: async () => JSON.stringify(body),
  } as unknown as Response;
}

export function problem(status: number, code: string, extra: Record<string, unknown> = {}): Response {
  return jsonResponse({ type: "about:blank", title: code, status, code, detail: "服务端文案", extra, retryable: false }, status);
}

export function installFetch(): FetchStub {
  const calls: FetchCall[] = [];
  const routes: Array<{ method: string; path: string; reply: Reply }> = [];
  vi.stubGlobal("fetch", (input: RequestInfo | URL, init: RequestInit = {}) => {
    const url = new URL(String(input), "http://localhost");
    const method = (init.method ?? "GET").toUpperCase();
    const body = typeof init.body === "string" ? (JSON.parse(init.body) as unknown) : init.body;
    const call: FetchCall = { method, url, body };
    calls.push(call);
    const route = [...routes].reverse().find((candidate) => candidate.method === method && candidate.path === url.pathname);
    if (!route) return Promise.reject(new Error(`用例没打桩这个请求：${method} ${url.pathname}`));
    return Promise.resolve().then(() => route.reply(call));
  });
  return {
    calls,
    on: (method, path, reply) => routes.push({ method, path, reply }),
    callsTo: (method, path) => calls.filter((call) => call.method === method && call.url.pathname === path),
  };
}

let locationPath = "";

function LocationProbe(): null {
  locationPath = useLocation().pathname;
  return null;
}

export function currentPath(): string {
  return locationPath;
}

export interface PageMount {
  mounted: UiMounted;
  client: QueryClient;
  unmount: () => Promise<void>;
}

export async function mountAt(path: string, routes: Array<{ path: string; element: ReactNode }>): Promise<PageMount> {
  const mounted = createUiMount();
  const client = createQueryClient();
  await mounted.render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[path]}>
        <LocationProbe />
        <Routes>
          {routes.map((route) => (
            <Route key={route.path} path={route.path} element={route.element} />
          ))}
          <Route path="*" element={<div data-probe="other" />} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );
  return {
    mounted,
    client,
    unmount: async () => {
      await mounted.unmount();
      client.clear();
    },
  };
}

/** 让挂起的 promise / 查询落定（真计时器下用）。 */
export async function settle(times = 6): Promise<void> {
  for (let i = 0; i < times; i += 1) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }
}

export function $(selector: string, root: ParentNode = document.body): HTMLElement | null {
  return root.querySelector<HTMLElement>(selector);
}

export function $$(selector: string, root: ParentNode = document.body): HTMLElement[] {
  return [...root.querySelectorAll<HTMLElement>(selector)];
}

export function buttonByText(text: string, root: ParentNode = document.body): HTMLButtonElement {
  const hit = [...root.querySelectorAll<HTMLButtonElement>("button")].find((button) => button.textContent?.includes(text));
  if (!hit) throw new Error(`找不到按钮「${text}」`);
  return hit;
}

export { makeAssignment, makeItem, makeSubmission, PRACTICE_OPTIONS } from "./testFixtures";
