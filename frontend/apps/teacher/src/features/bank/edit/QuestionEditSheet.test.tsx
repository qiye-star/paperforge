// @vitest-environment happy-dom
/**
 * 09c §7.9：题库就地编辑面板。真 `createQueryClient()` + 打桩的 `fetch`（按 method + pathname 路由），断言请求形状与看得到的东西：
 * 打开取详情、只发改过的字段（不发 status）、标签走 PUT、未保存守卫、上一题 / 下一题、保存失败保留表单、变式题的副标题与入口。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { MemoryRouter } from "react-router";
import { QueryClientProvider, type QueryClient } from "@tanstack/react-query";

import { createQueryClient, type QuestionDetail } from "@jianti/api-client";
import { $body, cancelIn, clickEl, confirmIn, createUiMount, dialogByTitle, flushMotion, queryDialog, typeValue, type UiMounted } from "@jianti/ui/test-utils";

import { makeQuestion } from "../bankFixtures";
import { DISCARD_CONFIRM_TITLE, QuestionEditSheet, type QuestionEditSheetProps } from "./QuestionEditSheet";

interface FetchCall {
  method: string;
  url: URL;
  body: unknown;
}

let calls: FetchCall[] = [];
let routes: Array<{ method: string; path: string; reply: (call: FetchCall) => Response }> = [];

function jsonResponse(body: unknown, status = 200): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: new Headers({ "content-type": "application/json" }),
    json: async () => body,
    text: async () => JSON.stringify(body),
  } as unknown as Response;
}

function problem(status: number, code: string, detail = "服务端文案"): Response {
  return jsonResponse({ type: "about:blank", title: code, status, code, detail, extra: {}, retryable: false }, status);
}

function on(method: string, path: string, reply: (call: FetchCall) => Response): void {
  routes.push({ method, path, reply });
}

function callsTo(method: string, path: string): FetchCall[] {
  return calls.filter((call) => call.method === method && call.url.pathname === path);
}

function detail(over: Partial<QuestionDetail> = {}): QuestionDetail {
  return {
    id: "q-5",
    documentId: "doc-1",
    sectionId: "sec-1",
    number: "5",
    type: "single",
    stem: "题干",
    options: [
      { key: "A", content: "甲" },
      { key: "B", content: "乙" },
    ],
    answer: "A",
    analysis: "解析",
    answerStatus: "present",
    pageNumber: 1,
    bbox: null,
    status: "approved",
    needsHumanReview: false,
    confidence: 0.9,
    score: 3,
    visibility: "private",
    folderId: null,
    sources: [],
    tags: [{ id: "t1", name: "函数", source: "manual" }],
    merge: null,
    mergeOptOut: false,
    ...over,
  } as QuestionDetail;
}

let mounted: UiMounted;
let client: QueryClient;
const onClose = vi.fn();
const onNavigate = vi.fn();
const onSaved = vi.fn();
const onDirtyChange = vi.fn();
const onWidthChange = vi.fn();
const onToggleCompare = vi.fn();

const ORIGINAL_CARD = makeQuestion({
  id: "q-5",
  number: "5",
  sources: [
    { documentId: "doc-1", documentName: "2021答案.pdf", hasAnswer: true, number: "5", questionId: "q-5", sectionLabel: "一、选择题", sourceRemoved: false, origin: "original", generatedFrom: null, uploadedAt: "2026-09-20T08:00:00Z" },
  ],
});

function props(over: Partial<QuestionEditSheetProps> = {}): QuestionEditSheetProps {
  return {
    open: true,
    questionId: "q-5",
    pageItems: [{ id: "q-5" }],
    card: ORIGINAL_CARD,
    compareOpen: false,
    onToggleCompare,
    onNavigate,
    onClose,
    onSaved,
    onDirtyChange,
    onWidthChange,
    subject: "数学",
    stage: "middle",
    ...over,
  };
}

async function render(over: Partial<QuestionEditSheetProps> = {}): Promise<void> {
  await mounted.render(
    <QueryClientProvider client={client}>
      <MemoryRouter>
        <QuestionEditSheet {...props(over)} />
      </MemoryRouter>
    </QueryClientProvider>,
  );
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

function sheet(): HTMLElement {
  return document.querySelector<HTMLElement>(".question-edit-sheet")!;
}

function stem(): HTMLTextAreaElement {
  return sheet().querySelector<HTMLTextAreaElement>("textarea")!;
}

function button(label: string): HTMLButtonElement {
  const hit = [...sheet().querySelectorAll<HTMLButtonElement>("button")].find((element) => element.getAttribute("aria-label") === label || element.textContent?.trim() === label);
  if (!hit) throw new Error(`没有按钮「${label}」`);
  return hit;
}

function stateText(): string {
  return sheet().querySelector(".ui-sheet-foot .state")?.textContent ?? "";
}

async function renderLoaded(over: Partial<QuestionEditSheetProps> = {}): Promise<void> {
  await render(over);
  await waitFor(() => sheet()?.querySelector("textarea") !== null, "表单到数");
}

beforeEach(() => {
  mounted = createUiMount();
  client = createQueryClient();
  calls = [];
  routes = [];
  vi.stubGlobal("fetch", (input: RequestInfo | URL, init: RequestInit = {}) => {
    const url = new URL(String(input), "http://localhost");
    const method = (init.method ?? "GET").toUpperCase();
    const body = typeof init.body === "string" ? (JSON.parse(init.body) as unknown) : undefined;
    const call: FetchCall = { method, url, body };
    calls.push(call);
    const route = [...routes].reverse().find((candidate) => candidate.method === method && (candidate.path.endsWith("*") ? url.pathname.startsWith(candidate.path.slice(0, -1)) : candidate.path === url.pathname));
    if (!route) return Promise.reject(new Error(`用例没打桩这个请求：${method} ${url.pathname}`));
    return Promise.resolve(route.reply(call));
  });
  on("GET", "/api/questions/*", (call) => jsonResponse(detail({ id: decodeURIComponent(call.url.pathname.split("/").pop()!) })));
  on("PATCH", "/api/questions/q-5", () => jsonResponse(detail()));
  on("PUT", "/api/questions/q-5/tags", (call) => jsonResponse((call.body as { names: string[] }).names.map((name, index) => ({ id: `t${index}`, name, source: "manual" }))));
  on("GET", "/api/bank/overview", () => jsonResponse({}));
});

afterEach(async () => {
  await mounted.unmount();
  client.clear();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
  document.body.innerHTML = "";
});

describe("QuestionEditSheet", () => {
  it("打开时 GET /questions/{id}，表单带出题干、选项、答案、知识点；焦点在「原卷对照」上", async () => {
    await renderLoaded();
    expect(callsTo("GET", "/api/questions/q-5")).toHaveLength(1);
    expect(stem().value).toBe("题干");
    const optionInputs = [...sheet().querySelectorAll<HTMLInputElement>(".opts input")].map((input) => input.value);
    expect(optionInputs).toEqual(["甲", "乙"]);
    expect([...sheet().querySelectorAll<HTMLTextAreaElement>("textarea")].map((element) => element.value)).toContain("A");
    expect(sheet().querySelector(".tag-edit .qtag")!.textContent).toContain("函数");
    expect(sheet().querySelector(".qd-title h2")!.textContent).toBe("第 5 题 · 单选题");
    expect(sheet().querySelector(".qd-title p")!.textContent).toContain("2021答案 · 一、选择题 · 第 5 题");
    expect(document.activeElement?.textContent).toContain("原卷对照");
    expect(stateText()).toBe("改完点保存，题库里这道题会同步更新");
  });

  it("改题干 → 「有未保存的修改」；保存只发 PATCH、body 只有 stem（没有 status），标签没改不发 PUT；成功后 Toast、onSaved、「已保存 · 刚刚」", async () => {
    await renderLoaded();
    await typeValue(stem(), "新题干");
    expect(stateText()).toBe("有未保存的修改");
    expect(onDirtyChange).toHaveBeenLastCalledWith(true);

    await clickEl(button("保存"));
    await waitFor(() => onSaved.mock.calls.length > 0, "保存成功");

    const patches = callsTo("PATCH", "/api/questions/q-5");
    expect(patches).toHaveLength(1);
    expect(patches[0]!.body).toEqual({ stem: "新题干" });
    expect(patches[0]!.body).not.toHaveProperty("status");
    expect(callsTo("PUT", "/api/questions/q-5/tags")).toHaveLength(0);
    expect(onSaved).toHaveBeenCalledWith("q-5", "5");
    expect($body(".ui-toasts")!.textContent).toContain("已保存第 5 题");
    expect(stateText()).toBe("已保存 · 刚刚");
    expect(onDirtyChange).toHaveBeenLastCalledWith(false);
  });

  it("去掉一个知识点再保存 → 只发 PUT /questions/{id}/tags，body { names: [...] }", async () => {
    await renderLoaded();
    await clickEl(sheet().querySelector('[aria-label="去掉知识点 函数"]'));
    expect(stateText()).toBe("有未保存的修改");
    await clickEl(button("保存"));
    await waitFor(() => onSaved.mock.calls.length > 0, "保存成功");
    expect(callsTo("PUT", "/api/questions/q-5/tags").map((call) => call.body)).toEqual([{ names: [] }]);
    expect(callsTo("PATCH", "/api/questions/q-5")).toHaveLength(0);
  });

  it("有改动时点关闭 → 先问「放弃未保存的修改？」；取消后面板还在，确认后 onClose", async () => {
    await renderLoaded();
    await clickEl(button("关闭"));
    expect(onClose).toHaveBeenCalledTimes(1); // 干净时直接关
    onClose.mockClear();

    await typeValue(stem(), "改了");
    await clickEl(button("关闭"));
    await flushMotion();
    expect(dialogByTitle(DISCARD_CONFIRM_TITLE).textContent).toContain("这道题改过的内容还没保存。");
    await cancelIn(DISCARD_CONFIRM_TITLE);
    expect(onClose).not.toHaveBeenCalled();
    expect(sheet()).not.toBeNull();
    expect(stem().value).toBe("改了");

    await clickEl(button("关闭"));
    await flushMotion();
    await confirmIn(DISCARD_CONFIRM_TITLE);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("上一题 / 下一题在 pageItems 里走（2 / 10），首尾禁用；有改动时先问", async () => {
    const pageItems = Array.from({ length: 10 }, (_, index) => ({ id: `q-${index + 1}` }));
    await renderLoaded({ questionId: "q-2", pageItems, card: null });
    expect(sheet().querySelector(".qd-step .num")!.textContent).toBe("2 / 10");
    await clickEl(button("下一题"));
    expect(onNavigate).toHaveBeenLastCalledWith("q-3");
    await clickEl(button("上一题"));
    expect(onNavigate).toHaveBeenLastCalledWith("q-1");

    await typeValue(stem(), "改了");
    onNavigate.mockClear();
    await clickEl(button("下一题"));
    await flushMotion();
    await cancelIn(DISCARD_CONFIRM_TITLE);
    expect(onNavigate).not.toHaveBeenCalled();
    await clickEl(button("下一题"));
    await flushMotion();
    await confirmIn(DISCARD_CONFIRM_TITLE);
    expect(onNavigate).toHaveBeenCalledWith("q-3");

    await render({ questionId: "q-1", pageItems, card: null });
    await waitFor(() => stem()?.value === "题干", "换到第 1 题");
    expect(button("上一题").disabled).toBe(true);
    expect(button("下一题").disabled).toBe(false);
    await render({ questionId: "q-10", pageItems, card: null });
    await waitFor(() => sheet().querySelector(".qd-step .num")!.textContent === "10 / 10", "换到第 10 题");
    expect(button("下一题").disabled).toBe(true);
    expect(queryDialog(DISCARD_CONFIRM_TITLE)).toBeNull();
  });

  it("保存失败（PATCH 409 conflict）→ 行内错误是 describeBankError 的文案，表单内容保留", async () => {
    on("PATCH", "/api/questions/q-5", () => problem(409, "conflict"));
    await renderLoaded();
    await typeValue(stem(), "新题干");
    await clickEl(button("保存"));
    await waitFor(() => sheet().querySelector(".qd-error") !== null, "错误出现");
    expect(sheet().querySelector('.qd-error[role="alert"]')!.textContent).toBe("操作失败（conflict）：服务端文案");
    expect(stem().value).toBe("新题干");
    expect(stateText()).toBe("有未保存的修改");
    expect(onSaved).not.toHaveBeenCalled();
  });

  it("PATCH 成功、PUT tags 失败：给出错误，但照样失效题库总览与这道题（题目其实已经改了）", async () => {
    on("PUT", "/api/questions/q-5/tags", () => problem(500, "internal_error"));
    const invalidate = vi.spyOn(client, "invalidateQueries");
    await renderLoaded();
    await typeValue(stem(), "新题干");
    await clickEl(sheet().querySelector('[aria-label="去掉知识点 函数"]'));
    await clickEl(button("保存"));
    await waitFor(() => sheet().querySelector(".qd-error") !== null, "错误出现");
    expect(callsTo("PATCH", "/api/questions/q-5")).toHaveLength(1);
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ["bank"] });
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ["questions", "q-5"] });
    expect(onSaved).not.toHaveBeenCalled();
  });

  it("分值不是数字：不发请求，行内提示「分值要是数字」", async () => {
    await renderLoaded();
    const score = [...sheet().querySelectorAll<HTMLInputElement>("input.num")][0]!;
    await typeValue(score, "abc");
    await clickEl(button("保存"));
    expect(sheet().querySelector(".field-error")!.textContent).toBe("分值要是数字");
    expect(callsTo("PATCH", "/api/questions/q-5")).toHaveLength(0);
  });

  it("变式题：没有「在审核台打开」；副标题是「变式 · 源自《…》」", async () => {
    const card = makeQuestion({
      id: "q-5",
      isVariation: true,
      document: { ...makeQuestion().document, origin: "generated", documentName: "AI 变式 · 2021答案.pdf" },
      sources: [{ documentId: "doc-1", documentName: "AI 变式 · 2021答案.pdf", hasAnswer: true, number: "5", questionId: "q-5", sectionLabel: "", sourceRemoved: false, origin: "generated", generatedFrom: null, uploadedAt: "2026-09-20T08:00:00Z" }],
    });
    await renderLoaded({ card });
    expect([...sheet().querySelectorAll("a")].some((link) => link.textContent?.includes("在审核台打开"))).toBe(false);
    const subtitle = sheet().querySelector(".qd-title p")!.textContent!;
    expect(subtitle.startsWith("变式 · 源自《2021答案》 · ")).toBe(true);
    expect(subtitle.endsWith(" 生成")).toBe(true);
    expect(subtitle).not.toContain("AI");
  });

  it("关上再打开同一道题：表单从服务端数据重新开始，不带回放弃掉的草稿", async () => {
    await renderLoaded();
    await typeValue(stem(), "改了没保存");
    await render({ open: false });
    await flushMotion();
    expect(onDirtyChange).toHaveBeenLastCalledWith(false);
    await renderLoaded({ open: true });
    expect(stem().value).toBe("题干");
    expect(stateText()).toBe("改完点保存，题库里这道题会同步更新");
  });

  it("原卷题有「在审核台打开」，指向这道题的审核台地址", async () => {
    await renderLoaded();
    const link = [...sheet().querySelectorAll<HTMLAnchorElement>("a")].find((element) => element.textContent?.includes("在审核台打开"));
    expect(link?.getAttribute("href")).toBe("/documents/doc-1/review?question=q-5");
  });
});

describe("QuestionEditSheet 共享快捷操作（14 D4）", () => {
  it("私人题：有「共享到校本库」，点击回调（题 id、school）；没传 onSetVisibility 则没有", async () => {
    const onSetVisibility = vi.fn();
    await renderLoaded({ onSetVisibility });
    await clickEl(button("共享到校本库"));
    expect(onSetVisibility).toHaveBeenCalledWith("q-5", "school");
    expect(sheet().querySelector("[data-unshare-action]")).toBeNull();
  });

  it("没传 onSetVisibility：面板里没有共享按钮", async () => {
    await renderLoaded();
    expect(sheet().querySelector("[data-share-action]")).toBeNull();
  });

  it("校本题：只有 canUnshare 时才有「取消共享」，回调 private；pending 时禁用", async () => {
    on("GET", "/api/questions/*", () => jsonResponse(detail({ visibility: "school" })));
    const onSetVisibility = vi.fn();
    await renderLoaded({ onSetVisibility });
    expect(sheet().querySelector("[data-unshare-action]")).toBeNull();
    expect(sheet().querySelector("[data-share-action]")).toBeNull();
    await mounted.unmount();

    mounted = createUiMount();
    await renderLoaded({ onSetVisibility, canUnshare: true, sharePending: true });
    expect((button("取消共享") as HTMLButtonElement).disabled).toBe(true);
    await mounted.unmount();

    mounted = createUiMount();
    await renderLoaded({ onSetVisibility, canUnshare: true });
    await clickEl(button("取消共享"));
    expect(onSetVisibility).toHaveBeenCalledWith("q-5", "private");
  });
});
