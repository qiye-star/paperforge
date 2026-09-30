// @vitest-environment happy-dom
/**
 * 组卷工作台（Task 12，J-Builder）的集成契约——Approach B：真 `createQueryClient()` + 全局打桩的 `fetch` +
 * `createMemoryRouter`（`useBlocker` 需要 data router），整页挂载真子组件，断言请求形状、地址栏与看得到的东西：
 *
 * 1. `/papers/new?ids=q-2,q-1` → 预览与已选列表都按 q-2、q-1（`resolveInitialPaperQuestions` 保序，不按服务端返回顺序）；
 * 2. 切版式预设后 `.paper-sheet` 的 `--paper-title-size` 变化；改分值后总分更新；
 * 3. 保存 → `POST /papers` 的请求体与 `toWriteBody` 一致 → 跳到 `/papers?paper=…`（这次跳转不被拦）；
 * 4. 打开 `/papers/p-1` 状态「已保存」、打印按钮可点（新标签页打开打印页）、改标题后「有未保存修改」且打印按钮禁用；
 * 5. 有未保存修改时点「卷库」弹页内确认，「留下」不走、「离开」才走；关页 `beforeunload` 被拦；
 * 6. 智能补齐的三种提示与请求体；`paper_question_unavailable` 的错误文案与「已不在题库」标记；
 * 7. 预览里点题出浮动工具条，「上移」改变顺序。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { flushMotion } from "@jianti/ui/test-utils";
import { act } from "react";
import { createMemoryRouter, RouterProvider, useLocation } from "react-router";
import { QueryClientProvider, type QueryClient } from "@tanstack/react-query";

import { createQueryClient, type BankOverview, type Paper } from "@jianti/api-client";
import { presetByKey } from "@jianti/domain";

import { buttonByText, click, createMount, flush, typeInto, type Mounted } from "../settings/shared/domTestUtils";
import { newPaperDraft } from "./builderModel";
import { PaperBuilderPage } from "./PaperBuilderPage";
import { makeBankQuestion, makeSettings } from "./paperFixtures";
import { paperReducer, toWriteBody } from "./paperReducer";

// ---------------------------------------------------------------------------
// fetch 打桩：按 `method + pathname` 路由，后注册的覆盖先注册的
// ---------------------------------------------------------------------------

interface FetchCall {
  method: string;
  url: URL;
  body: unknown;
}

type Reply = (call: FetchCall) => Response | Promise<Response>;

let calls: FetchCall[] = [];
let routes: Array<{ method: string; path: string; reply: Reply }> = [];

function jsonResponse(body: unknown, status = 200): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: new Headers({ "content-type": "application/json" }),
    json: async () => body,
    text: async () => JSON.stringify(body),
  } as unknown as Response;
}

function problem(status: number, code: string, extra: Record<string, unknown> = {}): Response {
  return jsonResponse({ type: "about:blank", title: code, status, code, detail: "服务端文案", extra, retryable: false }, status);
}

function on(method: string, path: string, reply: Reply): void {
  routes.push({ method, path, reply });
}

function installFetch(): void {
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

function callsTo(method: string, path: string): FetchCall[] {
  return calls.filter((call) => call.method === method && call.url.pathname === path);
}

// ---------------------------------------------------------------------------
// 夹具
// ---------------------------------------------------------------------------

const Q1 = makeBankQuestion({ id: "q-1", stem: "第一题题干" });
const Q2 = makeBankQuestion({ id: "q-2", stem: "第二题题干" });
const Q3 = makeBankQuestion({ id: "q-3", stem: "补进来的题", type: "fill" });

function emptyOverview(): BankOverview {
  return {
    items: [],
    pagination: { page: 1, pageCount: 0, pageSize: 30, total: 0 },
    stats: { approved: 0, papers: 0, total: 0, withAssets: 0 },
    tags: [],
    sources: [],
    folders: [],
    facets: { grades: [], regions: [], textbooks: [] },
    profile: { region: "", textbook: "", grades: [] },
  };
}

function savedPaper(over: Partial<Paper> = {}): Paper {
  return {
    id: "p-1",
    folderId: "f-1",
    title: "期中练习",
    subtitle: "",
    settings: makeSettings(),
    items: [
      { questionId: "q-1", sectionId: "objective", score: 5, inBank: true, question: Q1 },
      { questionId: "q-2", sectionId: "objective", score: 5, inBank: false, question: Q2 },
    ],
    totalScore: 10,
    createdAt: "2026-09-01T00:00:00Z",
    updatedAt: "2026-09-01T00:00:00Z",
    ...over,
  };
}

// ---------------------------------------------------------------------------
// 挂载
// ---------------------------------------------------------------------------

let mounted: Mounted;
let client: QueryClient;
let currentPath = "";
let openSpy: ReturnType<typeof vi.fn>;

function LocationProbe({ label }: { label: string }) {
  const location = useLocation();
  currentPath = `${location.pathname}${location.search}`;
  return <div className="probe">{label}</div>;
}

function PageWithProbe() {
  return (
    <>
      <PaperBuilderPage />
      <LocationProbe label="builder" />
    </>
  );
}

async function renderAt(entry: string) {
  const router = createMemoryRouter(
    [
      { path: "/papers/new", element: <PageWithProbe /> },
      { path: "/papers/:paperId", element: <PageWithProbe /> },
      { path: "/papers", element: <LocationProbe label="卷库页" /> },
    ],
    { initialEntries: [entry] },
  );
  await mounted.render(
    <QueryClientProvider client={client}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
  await flush();
  await flush();
}

function query<T extends Element = HTMLElement>(selector: string): T | null {
  return mounted.container.querySelector<T>(selector);
}

function listOrder(): string[] {
  return [...mounted.container.querySelectorAll(".pb-items [data-question-id]")].map((el) => el.getAttribute("data-question-id")!);
}

function previewStems(): string[] {
  return [...mounted.container.querySelectorAll(".paper-sheet .paper-question .paper-question-stem")].map((el) => el.textContent ?? "");
}

function statusText(): string {
  return query(".pb-status")?.textContent ?? "";
}

beforeEach(() => {
  mounted = createMount();
  client = createQueryClient();
  installFetch();
  on("GET", "/api/bank/overview", () => jsonResponse(emptyOverview()));
  on("GET", "/api/paper-templates", () => jsonResponse([]));
  on("GET", "/api/paper-presets", () => jsonResponse({ presets: [] }));
  on("GET", "/api/questions/approved", () => jsonResponse([Q1, Q2]));
  openSpy = vi.fn(() => null);
  vi.stubGlobal("open", openSpy);
  window.open = openSpy as unknown as typeof window.open;
});

afterEach(async () => {
  await mounted.unmount();
  client.clear();
  vi.unstubAllGlobals();
});

describe("PaperBuilderPage：新卷", () => {
  it("?ids=q-2,q-1 → 按地址栏顺序进预览与列表；默认标题 / 副标题；状态「有未保存修改」", async () => {
    await renderAt("/papers/new?ids=q-2,q-1");
    const approved = callsTo("GET", "/api/questions/approved");
    expect(approved).toHaveLength(1);
    expect(approved[0]!.url.searchParams.getAll("ids")).toEqual(["q-2", "q-1"]);
    expect(listOrder()).toEqual(["q-2", "q-1"]);
    expect(previewStems()).toEqual(["第二题题干", "第一题题干"]);
    expect(query<HTMLInputElement>('input[aria-label="试卷标题"]')?.value).toBe("初中数学练习卷");
    expect(query<HTMLInputElement>('input[aria-label="副标题"]')?.value).toBe("建议用时 90 分钟");
    expect(statusText()).toBe("有未保存修改");
  });

  it("没有题时「尚未选择题目」、保存禁用", async () => {
    await renderAt("/papers/new");
    expect(statusText()).toBe("尚未选择题目");
    expect(buttonByText(mounted.container, "保存到卷库")?.disabled).toBe(true);
    expect(buttonByText(mounted.container, "打印学生卷")?.disabled).toBe(true);
    expect(buttonByText(mounted.container, "打印学生卷")?.title).toBe("保存后可打印");
  });

  it("切版式预设后 .paper-sheet 的 --paper-title-size 变化", async () => {
    await renderAt("/papers/new?ids=q-2,q-1");
    const sheet = () => query<HTMLElement>(".paper-sheet")!;
    expect(sheet().style.getPropertyValue("--paper-title-size")).toBe("22pt");
    await click(query(".pb-layout-trigger"));
    await click(buttonByText(query(".pb-layout-menu")!, "日常作业"));
    expect(sheet().style.getPropertyValue("--paper-title-size")).toBe("20pt");
    expect(query(".pb-layout-trigger")?.textContent).toContain("日常作业");
  });

  it("改分值后总分更新；保存 → POST /papers 的请求体 = toWriteBody → 跳到卷库（不被拦）", async () => {
    on("POST", "/api/papers", () => jsonResponse(savedPaper({ id: "p-new", folderId: null }), 201));
    await renderAt("/papers/new?ids=q-2,q-1");
    expect(query(".pb-total-value")?.textContent).toBe("8");
    const firstScore = query(`.pb-items [data-question-id="q-2"] input[aria-label="分值"]`);
    await typeInto(firstScore, "6.5");
    expect(query(".pb-total-value")?.textContent).toBe("10.5");
    expect(statusText()).toBe("有未保存修改");

    let expected = paperReducer(newPaperDraft("数学", "middle"), { type: "addQuestions", questions: [Q2, Q1] });
    expected = paperReducer(expected, { type: "setItemScore", id: "q-2", score: 6.5 });

    await click(buttonByText(mounted.container, "保存到卷库"));
    await flush();
    await flush();
    const posts = callsTo("POST", "/api/papers");
    expect(posts).toHaveLength(1);
    expect(posts[0]!.body).toEqual({ ...toWriteBody(expected), folderId: null });
    expect(currentPath).toBe("/papers?paper=p-new");
    expect(document.querySelector('[role="dialog"],[role="alertdialog"]')).toBeNull();
  });

  it("保存失败 paper_question_unavailable：状态「保存失败」+ 文案，点名的题标「已不在题库」", async () => {
    on("POST", "/api/papers", () => problem(422, "paper_question_unavailable", { questionIds: ["q-1"] }));
    await renderAt("/papers/new?ids=q-2,q-1");
    await click(buttonByText(mounted.container, "保存到卷库"));
    await flush();
    await flush();
    expect(statusText()).toBe("保存失败");
    expect(query(".pb-status-error")?.textContent).toBe(
      "有题目已不在题库中，不能加入试卷。请移除标了『已不在题库』的题",
    );
    expect(query('.pb-items [data-question-id="q-1"]')?.textContent).toContain("已不在题库");
    expect(query('.pb-items [data-question-id="q-2"]')?.textContent).not.toContain("已不在题库");
    expect(currentPath).toBe("/papers/new?ids=q-2,q-1");
  });

  it("智能补齐：请求体带试卷学科学段与当前板块 / 条目；三种结果提示；补进的题进列表", async () => {
    let reply = () =>
      jsonResponse({
        additions: [{ sectionId: "fill", score: 4, question: Q3 }],
        total: 100,
        targetTotal: 100,
        shortfall: 0,
      });
    on("POST", "/api/papers/smart-fill", () => reply());
    await renderAt("/papers/new?ids=q-2,q-1");
    expect(query(".pb-smart-fill")?.textContent).toContain(
      "智能补齐只从「初中 · 数学」已入库的题里挑，不会重复已选题；补不满会告诉你差多少分。",
    );

    await click(buttonByText(mounted.container, "补齐到 100 分"));
    await flush();
    const body = callsTo("POST", "/api/papers/smart-fill")[0]!.body as Record<string, unknown>;
    expect(body).toMatchObject({ subject: "数学", stage: "middle", targetTotal: 100 });
    expect((body.items as unknown[]).length).toBe(2);
    expect((body.sections as { id: string }[]).map((section) => section.id)).toEqual(["choice", "fill", "answer"]);
    expect(query(".pb-smart-fill-result")?.textContent).toBe("已补 1 题，总分 100 分");
    expect(listOrder()).toEqual(["q-2", "q-1", "q-3"]);

    reply = () => jsonResponse({ additions: [], total: 12, targetTotal: 100, shortfall: 88 });
    await click(buttonByText(mounted.container, "补齐到 100 分"));
    await flush();
    expect(query(".pb-smart-fill-result")?.textContent).toBe("当前范围内没有可补的题，还差 88 分");

    const Q4 = makeBankQuestion({ id: "q-4", type: "fill" });
    reply = () =>
      jsonResponse({ additions: [{ sectionId: "fill", score: 4, question: Q4 }], total: 16, targetTotal: 100, shortfall: 84 });
    await click(buttonByText(mounted.container, "补齐到 100 分"));
    await flush();
    expect(query(".pb-smart-fill-result")?.textContent).toBe("已补 1 题，还差 84 分：当前范围内没有更多合适的题");
  });

  it("?ids= 超过 500 题：按地址栏顺序只取前 500 道，并提示忽略了几道（M-4）", async () => {
    const ids = Array.from({ length: 503 }, (_, i) => `q-${i}`);
    on("GET", "/api/questions/approved", (call) =>
      jsonResponse(call.url.searchParams.getAll("ids").map((id) => makeBankQuestion({ id, stem: `题 ${id}` }))),
    );
    await renderAt(`/papers/new?ids=${ids.join(",")}`);
    for (let i = 0; i < 20 && !query(".pb-notice")?.textContent?.includes("最多"); i += 1) await flush();
    expect(listOrder()).toEqual(ids.slice(0, 500));
    expect(query(".pb-notice")?.textContent).toContain("每份试卷最多 500 题，已忽略超出的 3 题");
  });

  it("预览里点题出浮动工具条，「上移」把它换到前面", async () => {
    await renderAt("/papers/new?ids=q-2,q-1");
    const blocks = mounted.container.querySelectorAll<HTMLElement>(".paper-sheet .paper-question");
    await click(blocks[1]!);
    const toolbar = query(".paper-sheet .pb-item-toolbar")!;
    expect(toolbar).not.toBeNull();
    expect(buttonByText(toolbar, "上移")?.disabled).toBe(false);
    await click(buttonByText(toolbar, "上移"));
    expect(listOrder()).toEqual(["q-1", "q-2"]);
    expect(previewStems()).toEqual(["第一题题干", "第二题题干"]);
    expect(query('.pb-items [data-question-id="q-1"]')?.classList.contains("is-selected")).toBe(true);
  });
});

describe("PaperBuilderPage：已保存的卷", () => {
  beforeEach(() => {
    on("GET", "/api/papers/p-1", () => jsonResponse(savedPaper()));
  });

  it("打开即「已保存」、打印按钮可点并在新标签页打开；inBank=false 标「已不在题库」", async () => {
    await renderAt("/papers/p-1");
    expect(statusText()).toBe("已保存");
    expect(query('.pb-items [data-question-id="q-2"]')?.textContent).toContain("已不在题库");
    const student = buttonByText(mounted.container, "打印学生卷")!;
    const answers = buttonByText(mounted.container, "打印答案卷")!;
    expect(student.disabled).toBe(false);
    await click(student);
    await click(answers);
    expect(openSpy).toHaveBeenNthCalledWith(1, "/papers/p-1/print", "_blank");
    expect(openSpy).toHaveBeenNthCalledWith(2, "/papers/p-1/print/answers", "_blank");
  });

  it("改标题后「有未保存修改」、打印按钮禁用；保存走 PUT 后带文件夹跳回卷库", async () => {
    on("PUT", "/api/papers/p-1", () => jsonResponse(savedPaper({ title: "期中练习（改）" })));
    await renderAt("/papers/p-1");
    await typeInto(query('input[aria-label="试卷标题"]'), "期中练习（改）");
    expect(statusText()).toBe("有未保存修改");
    expect(buttonByText(mounted.container, "打印学生卷")?.disabled).toBe(true);
    expect(buttonByText(mounted.container, "打印答案卷")?.title).toBe("保存后可打印");

    await click(buttonByText(mounted.container, "保存到卷库"));
    await flush();
    await flush();
    const puts = callsTo("PUT", "/api/papers/p-1");
    expect(puts).toHaveLength(1);
    expect((puts[0]!.body as { title: string }).title).toBe("期中练习（改）");
    expect(currentPath).toBe("/papers?paper=p-1&folder=f-1");
  });

  it("缓存里是改名前的旧数据（已失效、重取还没回来）：等新数据到了才建草稿，标题是新的（M-3）", async () => {
    client.setQueryData(["papers", "p-1"], savedPaper({ title: "改名前的标题" }));
    await client.invalidateQueries({ queryKey: ["papers"] });
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    on("GET", "/api/papers/p-1", async () => {
      await gate;
      return jsonResponse(savedPaper({ title: "改名后的标题" }));
    });
    await renderAt("/papers/p-1");
    expect(query('input[aria-label="试卷标题"]')).toBeNull();
    expect(mounted.container.textContent).toContain("正在打开试卷…");

    release();
    for (let i = 0; i < 10 && !query('input[aria-label="试卷标题"]'); i += 1) await flush();
    expect(query<HTMLInputElement>('input[aria-label="试卷标题"]')?.value).toBe("改名后的标题");
    expect(statusText()).toBe("已保存");
  });

  it("缓存里的数据还新鲜也照样重取一次再建草稿（refetchOnMount: always，M-3）", async () => {
    client.setQueryData(["papers", "p-1"], savedPaper({ title: "别的标签页改之前" }));
    await renderAt("/papers/p-1");
    for (let i = 0; i < 10 && !query('input[aria-label="试卷标题"]'); i += 1) await flush();
    expect(callsTo("GET", "/api/papers/p-1")).toHaveLength(1);
    expect(query<HTMLInputElement>('input[aria-label="试卷标题"]')?.value).toBe("期中练习");
  });

  it("有未保存修改时关页：beforeunload 同时设 returnValue = \"\"（老浏览器靠它弹确认）", async () => {
    await renderAt("/papers/p-1");
    await typeInto(query('input[aria-label="试卷标题"]'), "改过的标题");
    const unload = new Event("beforeunload", { cancelable: true });
    Object.defineProperty(unload, "returnValue", { value: "untouched", writable: true, configurable: true });
    window.dispatchEvent(unload);
    expect(unload.defaultPrevented).toBe(true);
    expect((unload as Event & { returnValue: unknown }).returnValue).toBe("");
  });

  it("没改动时点「卷库」直接走", async () => {
    await renderAt("/papers/p-1");
    await click(query(".pb-back"));
    await flush();
    expect(currentPath).toBe("/papers");
  });

  it("有未保存修改时离开要确认：「留下」不走、「离开」才走；关页 beforeunload 被拦", async () => {
    await renderAt("/papers/p-1");
    await typeInto(query('input[aria-label="试卷标题"]'), "改过的标题");

    const unload = new Event("beforeunload", { cancelable: true });
    window.dispatchEvent(unload);
    expect(unload.defaultPrevented).toBe(true);

    await click(query(".pb-back"));
    await flush();
    const dialog = () => document.querySelector('[role="dialog"],[role="alertdialog"]');
    expect(dialog()?.textContent).toContain("有未保存的修改，确定离开？");
    expect(currentPath).toBe("/papers/p-1");

    await click(buttonByText(dialog()!, "留下"));
    await flush();
    await flushMotion();
    expect(dialog()).toBeNull();
    expect(currentPath).toBe("/papers/p-1");

    await click(query(".pb-back"));
    await flush();
    await click(buttonByText(dialog()!, "离开"));
    await flush();
    expect(currentPath).toBe("/papers");
  });

  it("状态 error（保存失败）时离开同样要确认", async () => {
    on("PUT", "/api/papers/p-1", () => problem(422, "validation_failed", { reason: "material_not_contiguous" }));
    await renderAt("/papers/p-1");
    await typeInto(query('input[aria-label="试卷标题"]'), "改过的标题");
    await click(buttonByText(mounted.container, "保存到卷库"));
    await flush();
    await flush();
    expect(statusText()).toBe("保存失败");
    expect(query(".pb-status-error")?.textContent).toBe("同一则阅读材料的小题需要排在一起");

    await click(query(".pb-back"));
    await flush();
    expect(document.querySelector('[role="dialog"],[role="alertdialog"]')?.textContent).toContain("有未保存的修改，确定离开？");
    await act(async () => {
      await Promise.resolve();
    });
  });
});

// ---------------------------------------------------------------------------
// 阶段 14 D3：预设版本化——试卷按创建时记录的版本渲染，新卷用最新已发布版本
// ---------------------------------------------------------------------------

/** 中考数学 v2：只把标题字号改成 30pt，其余照 v1。 */
function zhongkaoV2(status: "published" | "retired" | "draft" = "published") {
  const { key, ...definition } = presetByKey("zhongkao_math");
  return {
    key,
    version: 2,
    status,
    definition: {
      ...definition,
      name: "中考数学（新版）",
      style: { ...definition.style, titleSize: 30 },
      sections: definition.sections.map((section) => ({ ...section })),
    },
  };
}

describe("PaperBuilderPage：预设版本", () => {
  const titleSize = () => query<HTMLElement>(".paper-sheet")!.style.getPropertyValue("--paper-title-size");

  it("旧卷记录 v1：发布了 v2 也仍按 v1 排版", async () => {
    on("GET", "/api/paper-presets", () => jsonResponse({ presets: [zhongkaoV2()] }));
    on("GET", "/api/papers/p-1", () =>
      jsonResponse(savedPaper({ settings: makeSettings({ presetKey: "zhongkao_math", presetVersion: 1 }) })),
    );
    await renderAt("/papers/p-1");
    expect(titleSize()).toBe("22pt");
  });

  it("没有记录版本的旧卷（服务端缺省读作 1）按 v1", async () => {
    on("GET", "/api/paper-presets", () => jsonResponse({ presets: [zhongkaoV2()] }));
    const legacy = makeSettings({ presetKey: "zhongkao_math" });
    delete legacy.presetVersion;
    on("GET", "/api/papers/p-1", () => jsonResponse(savedPaper({ settings: legacy })));
    await renderAt("/papers/p-1");
    expect(titleSize()).toBe("22pt");
  });

  it("卷记录 v2：按 v2 排版，保存时原样带回 presetVersion 2", async () => {
    on("GET", "/api/paper-presets", () => jsonResponse({ presets: [zhongkaoV2("retired")] }));
    on("GET", "/api/papers/p-1", () =>
      jsonResponse(savedPaper({ settings: makeSettings({ presetKey: "zhongkao_math", presetVersion: 2 }) })),
    );
    on("PUT", "/api/papers/p-1", () =>
      jsonResponse(savedPaper({ settings: makeSettings({ presetKey: "zhongkao_math", presetVersion: 2 }) })),
    );
    await renderAt("/papers/p-1");
    expect(titleSize()).toBe("30pt"); // 已停用的版本仍用来解析旧卷
    await typeInto(query('input[aria-label="试卷标题"]'), "改过的标题");
    await click(buttonByText(mounted.container, "保存到卷库"));
    await flush();
    const puts = callsTo("PUT", "/api/papers/p-1");
    expect(puts).toHaveLength(1);
    expect((puts[0]!.body as { settings: { presetVersion: number } }).settings.presetVersion).toBe(2);
  });

  it("新卷用最新已发布版本：按 v2 排版，保存请求带 presetVersion 2", async () => {
    on("GET", "/api/paper-presets", () => jsonResponse({ presets: [zhongkaoV2()] }));
    on("POST", "/api/papers", () => jsonResponse(savedPaper({ id: "p-new", folderId: null }), 201));
    await renderAt("/papers/new?ids=q-2,q-1");
    expect(titleSize()).toBe("30pt");
    await click(buttonByText(mounted.container, "保存到卷库"));
    await flush();
    await flush();
    const posts = callsTo("POST", "/api/papers");
    expect((posts[0]!.body as { settings: { presetVersion: number } }).settings.presetVersion).toBe(2);
  });

  it("草稿版本不用于新卷", async () => {
    on("GET", "/api/paper-presets", () => jsonResponse({ presets: [zhongkaoV2("draft")] }));
    await renderAt("/papers/new?ids=q-2,q-1");
    expect(titleSize()).toBe("22pt");
  });

  it("预设拉取失败不阻断：记录 v2 的旧卷回落 v1 排版，页面照常可编辑", async () => {
    on("GET", "/api/paper-presets", () => problem(404, "not_found"));
    on("GET", "/api/papers/p-1", () =>
      jsonResponse(savedPaper({ settings: makeSettings({ presetKey: "zhongkao_math", presetVersion: 2 }) })),
    );
    await renderAt("/papers/p-1");
    await flush();
    expect(titleSize()).toBe("22pt");
    expect(query('input[aria-label="试卷标题"]')).not.toBeNull();
  });

  it("新卷拉取失败：内置 v1，保存带 presetVersion 1", async () => {
    on("GET", "/api/paper-presets", () => problem(404, "not_found"));
    on("POST", "/api/papers", () => jsonResponse(savedPaper({ id: "p-new", folderId: null }), 201));
    await renderAt("/papers/new?ids=q-2,q-1");
    expect(titleSize()).toBe("22pt");
    await click(buttonByText(mounted.container, "保存到卷库"));
    await flush();
    await flush();
    const posts = callsTo("POST", "/api/papers");
    expect((posts[0]!.body as { settings: { presetVersion: number } }).settings.presetVersion).toBe(1);
  });
});
