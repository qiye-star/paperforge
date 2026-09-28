// @vitest-environment happy-dom
/**
 * 09c §7.10：原卷对照。页图与题框来自 `GET /documents/{id}/review`（按文档缓存），翻页只换页图，多来源切换换文档，
 * 变式题 / 原卷已移除不请求；它是非模态面板，页面上只有编辑面板那一层遮罩。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { MemoryRouter } from "react-router";
import { QueryClientProvider, type QueryClient } from "@tanstack/react-query";

import { createQueryClient, type BankQuestion, type components } from "@jianti/api-client";
import { clickEl, createUiMount, type UiMounted } from "@jianti/ui/test-utils";

import { makeQuestion } from "../bankFixtures";
import { QuestionEditSheet } from "./QuestionEditSheet";
import { SourceCompareSheet, type SourceCompareSheetProps } from "./SourceCompareSheet";

type QuestionSourceOut = components["schemas"]["QuestionSourceOut"];

interface FetchCall {
  method: string;
  url: URL;
}

let calls: FetchCall[] = [];
let failReview = false;

function jsonResponse(body: unknown, status = 200): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: new Headers({ "content-type": "application/json" }),
    json: async () => body,
    text: async () => JSON.stringify(body),
  } as unknown as Response;
}

function box(y: number) {
  return { x: 10, y, width: 80, height: 12 };
}

function reviewOf(documentId: string) {
  const question = (id: string, number: string, pageNumber: number, y: number) => ({
    id,
    number,
    pageNumber,
    regions: [
      { id: `${id}-q`, pageId: null, pageNumber, part: "question", position: 0, source: "manual", bbox: box(y) },
      { id: `${id}-a`, pageId: null, pageNumber: 1, part: "answer", position: 0, source: "manual", bbox: box(80) },
    ],
  });
  return {
    document: { id: documentId },
    pages: [1, 2, 3].map((pageNumber) => ({ id: `${documentId}-p${pageNumber}`, pageNumber, width: 800, height: 1100, status: "ready", imageUrl: `/img/${documentId}/${pageNumber}.jpg` })),
    sections: [{ id: "s1", questions: [question("q-5", "5", 2, 40), question("q-6", "6", 3, 20)] }],
    reviewReady: true,
    integrityFailure: null,
    sectionWarnings: [],
    stats: {},
  };
}

function reviewCalls(documentId?: string): FetchCall[] {
  return calls.filter((call) => call.method === "GET" && /\/api\/documents\/[^/]+\/review$/.test(call.url.pathname) && (!documentId || call.url.pathname === `/api/documents/${documentId}/review`));
}

function source(questionId: string, documentId: string, documentName: string, over: Partial<QuestionSourceOut> = {}): QuestionSourceOut {
  return { questionId, documentId, documentName, hasAnswer: true, number: questionId.replace("q-", ""), sectionLabel: "一、选择题", sourceRemoved: false, origin: "original", generatedFrom: null, uploadedAt: "2026-09-20T08:00:00Z", ...over };
}

function card(id: string, over: Partial<BankQuestion> = {}): BankQuestion {
  return makeQuestion({ id, number: id.replace("q-", ""), sources: [source(id, "doc-1", "2021答案.pdf")], ...over });
}

let mounted: UiMounted;
let client: QueryClient;
const onClose = vi.fn();
const onSourceChange = vi.fn();

function props(over: Partial<SourceCompareSheetProps> = {}): SourceCompareSheetProps {
  return { open: true, onClose, card: card("q-5"), sourceQuestionId: null, onSourceChange, editWidth: 600, ...over };
}

async function render(over: Partial<SourceCompareSheetProps> = {}): Promise<void> {
  await mounted.render(
    <QueryClientProvider client={client}>
      <MemoryRouter>
        <SourceCompareSheet {...props(over)} />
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

function panel(): HTMLElement {
  return document.querySelector<HTMLElement>(".source-compare-sheet")!;
}

function image(): string | null {
  return panel().querySelector(".scan-page img")?.getAttribute("src") ?? null;
}

beforeEach(() => {
  mounted = createUiMount();
  client = createQueryClient();
  calls = [];
  failReview = false;
  vi.stubGlobal("fetch", (input: RequestInfo | URL, init: RequestInit = {}) => {
    const url = new URL(String(input), "http://localhost");
    const method = (init.method ?? "GET").toUpperCase();
    calls.push({ method, url });
    const review = /^\/api\/documents\/([^/]+)\/review$/.exec(url.pathname);
    if (method === "GET" && review) {
      if (failReview) return Promise.resolve(jsonResponse({ type: "about:blank", title: "not_found", status: 404, code: "not_found", detail: "不存在", extra: {}, retryable: false }, 404));
      return Promise.resolve(jsonResponse(reviewOf(decodeURIComponent(review[1]!))));
    }
    const question = /^\/api\/questions\/([^/]+)$/.exec(url.pathname);
    if (method === "GET" && question) return Promise.resolve(jsonResponse({ id: question[1], documentId: "doc-1", number: "5", type: "single", stem: "题干", options: [], answer: "A", analysis: "", answerStatus: "present", score: 3, tags: [], sources: [] }));
    return Promise.reject(new Error(`用例没打桩这个请求：${method} ${url.pathname}`));
  });
});

afterEach(async () => {
  await mounted.unmount();
  client.clear();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
  document.body.innerHTML = "";
});

describe("SourceCompareSheet", () => {
  it("读 /documents/{id}/review，显示框所在页的图与「第 N 题」标签（只画 question 部分的框）", async () => {
    await render();
    await waitFor(() => image() !== null, "页图出现");
    expect(reviewCalls("doc-1")).toHaveLength(1);
    expect(image()).toBe("/img/doc-1/2.jpg");
    expect(panel().querySelectorAll(".scan-box")).toHaveLength(1);
    expect(panel().querySelector(".scan-label")!.textContent).toBe("第 5 题");
    expect(panel().querySelector(".qs-head p")!.textContent).toBe("《2021答案》第 2 页");
    expect(panel().querySelector(".pg .num")!.textContent).toBe("2 / 3");
  });

  it("同一份卷的两道题先后打开，只请求一次审核数据", async () => {
    await render();
    await waitFor(() => image() !== null, "第 5 题的页图");
    await render({ card: card("q-6") });
    await waitFor(() => panel().querySelector(".scan-label")?.textContent === "第 6 题", "换到第 6 题");
    expect(image()).toBe("/img/doc-1/3.jpg");
    expect(reviewCalls()).toHaveLength(1);
  });

  it("翻页后显示另一页的图、不画框", async () => {
    await render();
    await waitFor(() => image() !== null, "页图出现");
    await clickEl(panel().querySelector('[aria-label="上一页"]'));
    await waitFor(() => image() === "/img/doc-1/1.jpg", "翻到第 1 页");
    expect(panel().querySelector(".scan-box")).toBeNull();
    expect(panel().querySelector(".scan-label")).toBeNull();
    expect(panel().querySelector<HTMLButtonElement>('[aria-label="上一页"]')!.disabled).toBe(true);
  });

  it("多来源：胶囊「主版本」在前，点另一份回调 onSourceChange；切过去后换文档请求", async () => {
    const merged = card("q-5", { sources: [source("q-5", "doc-1", "2021答案.pdf"), source("q-7", "doc-2", "2021答案-副本.pdf", { number: "7" })] });
    await render({ card: merged });
    await waitFor(() => image() !== null, "主版本页图");
    const chips = [...panel().querySelectorAll<HTMLButtonElement>(".src-tabs .chip")];
    expect(chips.map((chip) => chip.textContent)).toEqual(["主版本", "2021答案-副本 · 一、选择题 · 第 7 题"]);
    expect(chips[0]!.getAttribute("aria-pressed")).toBe("true");
    await clickEl(chips[1]);
    expect(onSourceChange).toHaveBeenCalledWith("q-7");

    await render({ card: merged, sourceQuestionId: "q-7" });
    await waitFor(() => reviewCalls("doc-2").length === 1, "请求第二份文档");
    await waitFor(() => image()?.startsWith("/img/doc-2/") ?? false, "第二份文档的页图");
    expect(panel().querySelectorAll<HTMLButtonElement>(".src-tabs .chip")[1]!.getAttribute("aria-pressed")).toBe("true");
  });

  it("变式题与原卷已移除各显示对应空状态，不请求审核数据", async () => {
    const variation = card("q-9", { isVariation: true, document: { ...makeQuestion().document, origin: "generated", documentName: "AI 变式 · 2021答案.pdf" } });
    await render({ card: variation });
    expect(panel().querySelector(".ui-empty strong")!.textContent).toBe("变式题没有原卷");
    expect(panel().querySelector(".ui-empty p")!.textContent).toBe("变式 · 源自《2021答案》");

    await render({ card: card("q-5", { sources: [source("q-5", "doc-1", "2021答案.pdf", { sourceRemoved: true })] }) });
    expect(panel().querySelector(".ui-empty strong")!.textContent).toBe("原卷已移除");
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(reviewCalls()).toHaveLength(0);
  });

  it("审核数据读取失败 → 「原卷暂时打不开」，「重试」重新请求", async () => {
    failReview = true;
    await render();
    await waitFor(() => panel().querySelector(".ui-empty strong")?.textContent === "原卷暂时打不开", "失败空状态");
    failReview = false;
    await clickEl([...panel().querySelectorAll("button")].find((button) => button.textContent === "重试"));
    await waitFor(() => image() !== null, "重试后出现页图");
    expect(reviewCalls()).toHaveLength(2);
  });

  it("modal=false：和编辑面板一起开时，页面上只有编辑面板那一层遮罩；对照面板是编辑面板的伙伴（编辑面板不标 aria-modal）", async () => {
    await mounted.render(
      <QueryClientProvider client={client}>
        <MemoryRouter>
          <QuestionEditSheet
            open
            questionId="q-5"
            pageItems={[{ id: "q-5" }]}
            card={card("q-5")}
            compareOpen
            onToggleCompare={vi.fn()}
            onNavigate={vi.fn()}
            onClose={vi.fn()}
            onSaved={vi.fn()}
            onDirtyChange={vi.fn()}
            onWidthChange={vi.fn()}
            subject="数学"
            stage="middle"
          />
          <SourceCompareSheet {...props()} />
        </MemoryRouter>
      </QueryClientProvider>,
    );
    await waitFor(() => image() !== null, "页图出现");
    expect(document.querySelectorAll(".ui-sheet-scrim")).toHaveLength(1);
    expect(panel().hasAttribute("aria-modal")).toBe(false);
    expect(panel().hasAttribute("data-ui-sheet-companion")).toBe(true);
    expect(document.querySelector(".question-edit-sheet")!.hasAttribute("aria-modal")).toBe(false);
    expect(panel().style.right).toBe("600px");
  });
});
