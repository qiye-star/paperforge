/* eslint-disable react-refresh/only-export-components -- 测试工具文件，不参与热更新 */
/**
 * 成绩 / 错题本 / 练习三组 DOM 测试共用的挂载与打桩工具（只给 *.test.tsx 用）。
 * 照 apps/teacher 的写法：真 `createQueryClient()` + 全局打桩 `fetch`（按 method + pathname 路由）+ `MemoryRouter`，
 * 用 `@jianti/ui/test-utils` 的 `createUiMount`（createRoot + act，自带 UiProviders）。
 */
import { createQueryClient, type components } from "@jianti/api-client";
import { createUiMount, flushMotion, type UiMounted } from "@jianti/ui/test-utils";
import { QueryClientProvider } from "@tanstack/react-query";
import { act, type ReactElement } from "react";
import { MemoryRouter, Route, Routes, useLocation } from "react-router";
import { vi } from "vitest";

type Schemas = components["schemas"];

export interface FetchCall {
  method: string;
  url: URL;
  body: unknown;
}

type Reply = (call: FetchCall) => Response | Promise<Response>;

export function jsonResponse(body: unknown, status = 200): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: new Headers({ "content-type": "application/json" }),
    json: async () => body,
    text: async () => JSON.stringify(body),
  } as unknown as Response;
}

export function problem(status: number, code: string): Response {
  return jsonResponse({ type: "about:blank", title: code, status, code, detail: "服务端文案", extra: {}, retryable: false }, status);
}

export function emptyResponse(status = 204): Response {
  return { ok: true, status, headers: new Headers(), json: async () => null, text: async () => "" } as unknown as Response;
}

export interface FetchStub {
  calls: FetchCall[];
  on: (method: string, path: string, reply: Reply) => void;
  callsTo: (method: string, path: string) => FetchCall[];
}

export function installFetch(): FetchStub {
  const calls: FetchCall[] = [];
  const routes: Array<{ method: string; path: string; reply: Reply }> = [];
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
  return {
    calls,
    on: (method, path, reply) => routes.push({ method, path, reply }),
    callsTo: (method, path) => calls.filter((call) => call.method === method && call.url.pathname === path),
  };
}

export const location = { path: "" };

function LocationProbe() {
  const current = useLocation();
  location.path = current.pathname;
  return null;
}

/** 在 `path`（路由模式）下挂载 `element`，初始地址 `at`。另挂一个 `/practice/:sessionId` 占位，用来断言跳转。 */
export async function mountAt(element: ReactElement, path: string, at: string): Promise<UiMounted> {
  const mounted = createUiMount();
  const client = createQueryClient();
  await mounted.render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[at]}>
        <LocationProbe />
        <div className="student-stage" data-stage="middle">
          <Routes>
            <Route path={path} element={element} />
            {path !== "/practice/:sessionId" ? <Route path="/practice/:sessionId" element={<p data-practice-landing>练习页</p>} /> : null}
            <Route path="*" element={<p data-elsewhere>别处</p>} />
          </Routes>
        </div>
      </MemoryRouter>
    </QueryClientProvider>,
  );
  await settle();
  return mounted;
}

/** 等请求与重渲染落定（fetch 桩是 Promise.resolve，几轮微任务 + 两帧足够）。 */
export async function settle(rounds = 4): Promise<void> {
  for (let index = 0; index < rounds; index += 1) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }
  await flushMotion();
}

export async function click(element: Element | null | undefined): Promise<void> {
  if (!element) throw new Error("click: 元素不存在");
  await act(async () => {
    (element as HTMLElement).click();
  });
  await settle();
}

export function buttonByText(root: ParentNode, text: string): HTMLButtonElement | null {
  return [...root.querySelectorAll("button")].find((button) => button.textContent?.trim().includes(text)) ?? null;
}

/** 全页不含「AI」字样、不含朱红（attention / danger）类。 */
export function expectNoAiNoAttention(root: HTMLElement): void {
  const text = root.textContent ?? "";
  if (/AI/.test(text)) throw new Error(`页面文案出现了「AI」：${text.slice(0, 200)}`);
  const red = [...root.querySelectorAll("[class]")].filter((element) => /attention|danger/.test(element.getAttribute("class") ?? ""));
  if (red.length > 0) throw new Error(`页面用了朱红类：${red.map((element) => element.getAttribute("class")).join(" | ")}`);
}

// ---------------------------------------------------------------------------
// 夹具
// ---------------------------------------------------------------------------

export function makeQuestion(over: Partial<Schemas["ResultQuestionOut"]> = {}): Schemas["ResultQuestionOut"] {
  return {
    number: "1",
    type: "single",
    stem: "下列各数中，是无理数的是（　　）",
    options: [
      { key: "A", content: "0" },
      { key: "B", content: "1/3" },
      { key: "C", content: "$\\sqrt{2}$" },
      { key: "D", content: "3.14" },
    ],
    assets: [],
    material: null,
    answer: "C",
    analysis: "√2 是无限不循环小数。",
    ...over,
  };
}

export function makeAnswer(over: Partial<Schemas["AnswerOut"]> = {}): Schemas["AnswerOut"] {
  return { choiceKeys: null, text: null, images: [], answeredAt: "2026-09-21T08:00:00Z", ...over };
}

export function makeMistake(over: Partial<Schemas["MistakeOut"]> = {}): Schemas["MistakeOut"] {
  return {
    questionId: "q-1",
    question: makeQuestion(),
    wrongCount: 2,
    firstWrongAt: "2026-09-20T08:00:00Z",
    lastWrongAt: "2026-09-22T08:00:00Z",
    masteredAt: null,
    source: "assignment",
    practicable: true,
    ...over,
  };
}

export function makeSession(over: Partial<Schemas["PracticeSessionOut"]> = {}): Schemas["PracticeSessionOut"] {
  return {
    id: "s-1",
    mode: "by_tag",
    assignmentId: null,
    retrySubmissionId: null,
    status: "in_progress",
    startedAt: "2026-09-28T08:00:00Z",
    finishedAt: null,
    results: null,
    answers: null,
    questions: [],
    ...over,
  };
}
