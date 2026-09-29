/**
 * 作业页 DOM 测试共用的打桩工具（只给 `*.test.tsx` 用）：全局 `fetch` 按 `method + pathname` 路由（后注册的覆盖先注册的），
 * 夹具工厂，以及带 `QueryClientProvider` + `MemoryRouter` 的挂载外壳（照 `papers/PaperLibraryPage.test.tsx` 的 Approach B）。
 */
import { act, type ReactElement, type ReactNode } from "react";
import { MemoryRouter, Route, Routes, useLocation } from "react-router";
import { QueryClientProvider, type QueryClient } from "@tanstack/react-query";
import { vi } from "vitest";
import type { AssignmentPreview, AssignmentSummary, ClassSummary } from "@jianti/api-client";

export interface FetchCall {
  method: string;
  url: URL;
  body: unknown;
}

type Reply = (call: FetchCall) => Response | Promise<Response>;

let calls: FetchCall[] = [];
let routes: Array<{ method: string; path: string; reply: Reply }> = [];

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

export function on(method: string, path: string, reply: Reply): void {
  routes.push({ method, path, reply });
}

export function installFetch(): void {
  calls = [];
  routes = [];
  vi.stubGlobal("fetch", (input: RequestInfo | URL, init: RequestInit = {}) => {
    const url = new URL(String(input), "http://localhost");
    const method = (init.method ?? "GET").toUpperCase();
    const body = typeof init.body === "string" ? (JSON.parse(init.body) as unknown) : undefined;
    const call: FetchCall = { method, url, body };
    calls.push(call);
    const route = [...routes].reverse().find((candidate) => candidate.method === method && candidate.path === url.pathname);
    if (!route) return Promise.reject(new Error(`用例没打桩这个请求：${method} ${url.pathname}${url.search}`));
    return Promise.resolve(route.reply(call));
  });
}

export function callsTo(method: string, path: string): FetchCall[] {
  return calls.filter((call) => call.method === method && call.url.pathname === path);
}

export async function waitFor(predicate: () => boolean, label: string): Promise<void> {
  for (let attempt = 0; attempt < 80; attempt += 1) {
    if (predicate()) return;
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 5));
    });
  }
  throw new Error(`等待超时：${label}`);
}

export function makeClass(over: Partial<ClassSummary> = {}): ClassSummary {
  return {
    id: "c-1",
    name: "初二(3)班",
    grade: "八年级",
    subject: "数学",
    schoolYear: "2026-2027",
    studentCount: 42,
    archived: false,
    myRole: "lead",
    ...over,
  };
}

export function makePreview(over: Partial<AssignmentPreview> = {}): AssignmentPreview {
  return { questionCount: 12, missingAnswerCount: 0, missingAnswerNumbers: [], subjectiveCount: 0, totalScore: 100, ...over };
}

export function makeAssignment(over: Partial<AssignmentSummary> = {}): AssignmentSummary {
  return {
    id: "a-1",
    title: "方程与不等式周测",
    code: "7KQ2M9XA",
    status: "active",
    answerMode: "online",
    dueAt: null,
    totalScore: 100,
    partialCreditMultiple: false,
    joinCodeEnabled: true,
    retryEnabled: true,
    retryReveal: "after_published",
    retryQuestionMode: "original",
    classes: [{ id: "c-1", name: "初二(3)班" }],
    counts: { assigned: 0, inProgress: 0, grading: 0, toReview: 0, reviewed: 0, published: 0 },
    ...over,
  };
}

/** 当前路由路径（`LocationProbe` 每次渲染写入）。 */
export const probe = { path: "" };

function LocationProbe(): null {
  probe.path = useLocation().pathname;
  return null;
}

export function Harness({
  client,
  entry,
  path,
  children,
}: {
  client: QueryClient;
  entry: string;
  path: string;
  children: ReactNode;
}): ReactElement {
  return (
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[entry]}>
        <Routes>
          <Route path={path} element={children} />
          <Route path="/assignments/:assignmentId" element={<p className="grading-probe">批改台</p>} />
          <Route path="/papers" element={<p className="papers-probe">卷库</p>} />
          <Route path="/classes" element={<p className="classes-probe">班级</p>} />
        </Routes>
        <LocationProbe />
      </MemoryRouter>
    </QueryClientProvider>
  );
}

export function buttonIn(root: ParentNode, text: string): HTMLButtonElement | undefined {
  return [...root.querySelectorAll<HTMLButtonElement>("button")].find((button) => button.textContent?.trim() === text);
}
