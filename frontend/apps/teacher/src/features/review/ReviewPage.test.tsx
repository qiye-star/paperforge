// @vitest-environment happy-dom
/**
 * 审核台容器（T18）的集成契约 —— docs/plan/10 §3.3/§3.9、docs/rebuild/10 §2.4。
 *
 * 这一层一个人担三件事（路由取数、reducer 的唯一持有者、落库编排），所以这里的测试**整页挂载**
 * （`ReviewPage` + 真 `PageStage`/`QuestionList`/`QuestionEditor`），断言的都是"用户能观察到、
 * 或者请求形状能证明"的东西，不看内部标志位：
 *
 * 1. **SSE `done` → 失效重取，且重取不打断人**：假的 `EventSourceLike` 推一个 `done`，断言
 *    `GET /documents/{id}/review` 真的被重打了一次（`qk.documentReview` 的观察者级证据，不是
 *    "某个内部 flag 翻成了 true"），并且**选中的第 2 题还在、未保存的编辑还在、舞台 DOM 节点
 *    与 scrollTop 都没变**——这就是 MERGE 而不是 HYDRATE 的差别。
 * 2. **输入框内的 Delete 不删框选**：焦点在 `input`/`textarea`/`[contenteditable]` 里按 Delete
 *    不发任何请求；在别处按才 `PUT /questions/{id}/regions`。
 * 3. **「采纳全部」只发一条** `POST /questions/batch-update`，updates 逐题异构，**没有**退化成
 *    N 条 `PATCH /questions/{id}`（R22）。
 * 4. **双 Context 拆分**：拖拽一帧（`PATCH_BOX`）不重渲染 `QuestionList`，但重渲染 `PageStage`。
 *    用 `vi.mock` 包一层渲染计数器钉死——这条同时钉住了「`dispatch` 必须恒稳定」。
 * 5. **分节改名 / 换节**各自落到 `PATCH /documents/{id}/sections/{id}` 与
 *    `PATCH /questions/{id}`（后者靠 T18 在 `wrappedDispatch` 里补的 `MARK_QUESTION_DIRTY`）。
 * 6. **入库 409 `review_not_ready`** 呈现就绪提示条的可操作行（缺页 + 非法题号），而不是一句
 *    通用错误，也不把顶栏的保存状态卡在"提交中"；**点「跳转修正」后提示条仍在**（多行工作流
 *    不能被第一次跳转整条抹掉）。
 * 7. **挂标签成功**后脏标记收起（标签不在 PATCH 差异里，旧实现清不掉，保存（1）永远挂着）；
 *    **挂标签失败**时错误可见、这枚标签被回滚回候选列表（一次点击即重试）、脏标记不残留。
 * 8. **删除键的边界**再加两条：模态对话框开着、或带修饰键的 Delete/Backspace 一律放行；裸
 *    Delete 仍删当前页框选。
 * 9. **批量移出题库**的回执（reducer 的 `bulk.notice`）真的渲染出来。
 * 10. **手动补题**把本节第一个缺号预填进 prompt（验收 27）。
 *
 * `fetch` 是全局打桩的（`apiFetch` 用裸 `fetch`，没有 token 时不带 Authorization，不需要
 * session），按 `method + 路径后缀` 路由到构造好的应答；`/tags` 这类旁路查询也给一份空应答，
 * 不让无关的 4xx 噪声干扰断言。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, createElement, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter, Route, Routes } from "react-router";
import { QueryClientProvider, type QueryClient } from "@tanstack/react-query";

import {
  createQueryClient,
  qk,
  type components,
  type EventSourceFactory,
  type EventSourceLike,
} from "@jianti/api-client";

import { ReviewPage, type ReviewPageProps } from "./ReviewPage";
import type { ReviewDocumentPayload } from "./reviewMachine";
// 只取类型：`vi.mock` 会把模块本身换掉，这两个绑定不参与运行时，只用来给计数包装函数定类型。
import type { PageStage as PageStageComponent } from "./PageStage";
import type { QuestionList as QuestionListComponent } from "./QuestionList";

type BBox = components["schemas"]["BBox"];
type WireAsset = components["schemas"]["QuestionAssetOut"];

// ---------------------------------------------------------------------------
// 渲染计数器（双 Context 拆分的守卫）
//
// `QuestionList`/`PageStage` 是容器内部实现，测试没法从外面给它们套一层包装，所以 mock 模块
// 本身、包一层计数再转调真实现。`vi.mock` 的工厂会被提升到 import 之前，计数器因此必须用
// `vi.hoisted` 建。
// ---------------------------------------------------------------------------

const counters = vi.hoisted(() => ({ questionList: 0, pageStage: 0 }));

vi.mock("./QuestionList", async (importOriginal) => {
  const actual = (await importOriginal()) as { QuestionList: typeof QuestionListComponent };
  return {
    ...actual,
    QuestionList: (props: Parameters<typeof QuestionListComponent>[0]): ReactElement => {
      counters.questionList += 1;
      return actual.QuestionList(props);
    },
  };
});

vi.mock("./PageStage", async (importOriginal) => {
  const actual = (await importOriginal()) as { PageStage: typeof PageStageComponent };
  return {
    ...actual,
    PageStage: (props: Parameters<typeof PageStageComponent>[0]): ReactElement => {
      counters.pageStage += 1;
      return actual.PageStage(props);
    },
  };
});

// ---------------------------------------------------------------------------
// 夹具
// ---------------------------------------------------------------------------

const DOC_ID = "doc-1";
const REGION_1: BBox = { x: 8, y: 8, width: 84, height: 36 };
const REGION_2: BBox = { x: 10, y: 12, width: 70, height: 30 };
/** q-1 的第二段框选（第 2 页）——删掉第 1 页那段后它变成主框，PUT regions 才有可断言的差量。 */
const REGION_3: BBox = { x: 12, y: 14, width: 60, height: 26 };

function asset(over: Partial<WireAsset> & { id: string; bbox: BBox; pageId: string }): WireAsset {
  return {
    createdAt: "2026-01-01T00:00:00Z",
    cropKey: null,
    imageUrl: null,
    kind: "figure",
    label: "",
    nativeHeight: null,
    nativeWidth: null,
    optionKey: null,
    position: 0,
    role: "question",
    source: "pdf_xobject",
    sourceKey: null,
    ...over,
  };
}

/**
 * 一份两节两题的审核组合。
 *
 * - `s-2`（空节）是给"换节"用例准备的落点：只有一个节就没得换。
 * - `q-1` 有**两段**框选（第 1、2 页），按 Delete 删掉当前页那段之后还剩一段。
 * - 两道题各带一条可自动写回的未处理差异（`answer` / `stem`），且采纳后的值与正文**不同**——
 *   否则 `buildQuestionPatch` 算出的差量为空，"采纳全部"就会被当成无改动跳过，用例也就白测了。
 */
function payload(stemOfQ1 = "题干一"): ReviewDocumentPayload {
  return {
    document: {
      id: DOC_ID,
      name: "2020年数学.pdf",
      mimeType: "application/pdf",
      pageCount: 2,
      status: "reviewing",
      contentKind: "with_answers",
      error: null,
      grade: "高三",
      subject: "数学",
      sourceExamType: null,
      sourceRegion: null,
      sourceSchool: null,
      sourceTextbook: null,
      sourceYear: 2020,
    },
    pages: [
      { id: "p-1", pageNumber: 1, width: 700, height: 1000, imageUrl: "https://minio.local/p1.jpg", status: "ready" },
      { id: "p-2", pageNumber: 2, width: 700, height: 1000, imageUrl: "https://minio.local/p2.jpg", status: "ready" },
    ],
    sections: [
      {
        id: "s-1",
        label: "一、选择题",
        subject: "数学",
        ordinal: 0,
        isQuestionSection: true,
        pageFrom: 1,
        pageTo: 2,
        missingNumbers: [],
        questions: [
          {
            id: "q-1",
            documentId: DOC_ID,
            sectionId: "s-1",
            folderId: null,
            visibility: "private",
            number: "1",
            type: "single",
            stem: stemOfQ1,
            options: null,
            answer: "A",
            answerSource: null,
            answerStatus: "present",
            analysis: "",
            score: 5,
            pageNumber: 1,
            bbox: REGION_1,
            regions: [
              { id: "r-1", pageId: "p-1", pageNumber: 1, position: 0, bbox: REGION_1 },
              { id: "r-3", pageId: "p-2", pageNumber: 2, position: 1, bbox: REGION_3 },
            ],
            assets: [asset({ id: "a-1", pageId: "p-1", bbox: { x: 20, y: 25, width: 15, height: 10 } })],
            tags: [],
            status: "pending",
            needsHumanReview: false,
            confidence: 0.9,
            agreement: "both_agree",
            fieldDiff: [{ field: "answer", textValue: "C", visionValue: "B", similarity: 0.4 }],
          },
          {
            id: "q-2",
            documentId: DOC_ID,
            sectionId: "s-1",
            folderId: null,
            visibility: "private",
            number: "2",
            type: "single",
            stem: "题干二",
            options: null,
            answer: "B",
            answerSource: null,
            answerStatus: "present",
            analysis: "",
            score: 5,
            pageNumber: 2,
            bbox: REGION_2,
            regions: [{ id: "r-2", pageId: "p-2", pageNumber: 2, position: 0, bbox: REGION_2 }],
            assets: [],
            tags: [],
            status: "pending",
            needsHumanReview: false,
            confidence: 0.9,
            agreement: "both_agree",
            fieldDiff: [{ field: "stem", textValue: "题干二（文字层）", visionValue: "题干二（视觉）", similarity: 0.5 }],
          },
        ],
      },
      {
        id: "s-2",
        label: "二、填空题",
        subject: "数学",
        ordinal: 1,
        isQuestionSection: true,
        pageFrom: 2,
        pageTo: 2,
        missingNumbers: [],
        questions: [],
      },
    ],
    reviewReady: true,
    integrityFailure: null,
    sectionWarnings: [],
    stats: {
      autoIngestCount: 0,
      conflictCount: 2,
      pendingCount: 2,
      questionCount: 2,
      textOnlyCount: 0,
      visionOnlyCount: 0,
      visionSingleCount: 0,
    },
  };
}

/** 夹具第一节 / 第一节第一题——`noUncheckedIndexedAccess` 下就地取下标会是 `T | undefined`。 */
function firstSectionOf(
  value: ReviewDocumentPayload,
): ReviewDocumentPayload["sections"][number] {
  const section = value.sections[0];
  if (!section) throw new Error("夹具没有分节");
  return section;
}

function firstQuestionOf(
  value: ReviewDocumentPayload,
): ReviewDocumentPayload["sections"][number]["questions"][number] {
  const question = firstSectionOf(value).questions[0];
  if (!question) throw new Error("夹具第一节没有题目");
  return question;
}

// ---------------------------------------------------------------------------
// 假的 SSE 传输层
// ---------------------------------------------------------------------------
class FakeEventSource implements EventSourceLike {
  static readonly opened: FakeEventSource[] = [];

  readonly listeners = new Map<string, Array<(event: MessageEvent) => void>>();
  closed = false;

  constructor(readonly url: string) {
    FakeEventSource.opened.push(this);
  }

  addEventListener(type: string, listener: (event: MessageEvent) => void): void {
    const list = this.listeners.get(type) ?? [];
    list.push(listener);
    this.listeners.set(type, list);
  }

  removeEventListener(type: string, listener: (event: MessageEvent) => void): void {
    const list = this.listeners.get(type);
    if (!list) return;
    this.listeners.set(
      type,
      list.filter((item) => item !== listener),
    );
  }

  close(): void {
    this.closed = true;
  }

  /** 推一个具名事件（`data` 是 SSE 的原始 payload 字符串）。 */
  emit(type: string, data: string): void {
    for (const listener of this.listeners.get(type) ?? []) {
      listener({ data } as MessageEvent);
    }
  }
}

/** 最近的连接（页面只会开一条）。 */
function lastSource(): FakeEventSource {
  const source = FakeEventSource.opened.at(-1);
  if (!source) throw new Error("页面还没有打开 SSE 连接");
  return source;
}

// ---------------------------------------------------------------------------
// fetch 打桩：按 method + 路径后缀路由
// ---------------------------------------------------------------------------

interface FetchCall {
  method: string;
  url: string;
  body: unknown;
}

interface FakeReply {
  status?: number;
  body?: unknown;
}

interface FakeRoute {
  method: string;
  path: string;
  /** 第 1 次命中用 `replies[0]`，第 2 次用 `replies[1]`，之后的命中都用最后一项。 */
  replies: FakeReply[];
  served: number;
}

let calls: FetchCall[] = [];
let routes: FakeRoute[] = [];

function jsonResponse(body: unknown, status = 200): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: new Headers({ "content-type": "application/json" }),
    json: async () => body,
    text: async () => JSON.stringify(body),
  } as unknown as Response;
}

function addRoute(method: string, path: string, ...replies: FakeReply[]): FakeRoute {
  const route: FakeRoute = { method, path, replies, served: 0 };
  routes.push(route);
  return route;
}

function installFetch(): void {
  calls = [];
  vi.stubGlobal("fetch", (input: RequestInfo | URL, init: RequestInit = {}) => {
    const url = String(input);
    const method = (init.method ?? "GET").toUpperCase();
    const body = typeof init.body === "string" ? (JSON.parse(init.body) as unknown) : undefined;
    calls.push({ method, url, body });

    const route = routes.find(
      (candidate) => candidate.method === method && url.endsWith(candidate.path),
    );
    if (!route) {
      return Promise.reject(new Error(`用例没打桩这个请求：${method} ${url}`));
    }
    const reply = route.replies[Math.min(route.served, route.replies.length - 1)];
    route.served += 1;
    if (!reply) return Promise.reject(new Error(`用例没给应答：${method} ${url}`));
    return Promise.resolve(jsonResponse(reply.body ?? {}, reply.status ?? 200));
  });
}

function callsOf(method: string, pathSuffix: string): FetchCall[] {
  return calls.filter((call) => call.method === method && call.url.endsWith(pathSuffix));
}

// ---------------------------------------------------------------------------
// 挂载
// ---------------------------------------------------------------------------

let container: HTMLDivElement;
let root: Root;
let client: QueryClient;
let frameCallbacks: Array<() => void>;

function Harness({ props }: { props?: ReviewPageProps }): ReactElement {
  return (
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[`/documents/${DOC_ID}/review`]}>
        <Routes>
          <Route path="/documents/:documentId/review" element={<ReviewPage {...props} />} />
          <Route path="/" element={createElement("div", { "data-home": true })} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>
  );
}

async function renderPage(props?: ReviewPageProps): Promise<void> {
  await act(async () => {
    root.render(createElement(Harness, { props }));
  });
  // 第 1 次 GET 回来 → 渲染审核界面；再等一拍让旁路查询（/tags）落定。
  await waitFor(() => queryElement("[data-review-approve]") !== null, "审核界面挂载");
  await flush();
}

function queryElement<T extends Element = HTMLElement>(selector: string): T | null {
  return container.querySelector<T>(selector);
}

function requireElement<T extends Element = HTMLElement>(selector: string): T {
  const element = container.querySelector<T>(selector);
  if (!element) throw new Error(`找不到元素：${selector}`);
  return element;
}

/** 让挂起的 promise 链跑完（打桩的 fetch 全是同步 resolve，几拍微任务就够）。 */
async function flush(): Promise<void> {
  for (let turn = 0; turn < 6; turn += 1) {
    await act(async () => {
      await Promise.resolve();
    });
  }
}

async function waitFor(predicate: () => boolean, label = "条件"): Promise<void> {
  for (let attempt = 0; attempt < 60; attempt += 1) {
    if (predicate()) return;
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 5));
    });
  }
  throw new Error(`等待超时：${label}`);
}

function flushFrames(): void {
  const current = frameCallbacks;
  frameCallbacks = [];
  for (const callback of current) callback();
}

function pointerEvent(type: string, init: { clientX?: number; clientY?: number } = {}): MouseEvent {
  const Ctor: typeof MouseEvent =
    typeof PointerEvent === "function" ? (PointerEvent as unknown as typeof MouseEvent) : MouseEvent;
  return new Ctor(type, { bubbles: true, cancelable: true, ...init });
}

/** happy-dom 没有布局——手工给页面元素一个 rect（宽 800 ≈ 与 zoom 基准等价的换算面）。 */
function stubPageRect(): void {
  for (const element of container.querySelectorAll(".exam-page")) {
    element.getBoundingClientRect = () =>
      ({ width: 800, height: 1000, top: 0, left: 0, bottom: 1000, right: 800, x: 0, y: 0 }) as DOMRect;
  }
}

/**
 * React 受控控件的改值。
 *
 * 必须走**原型上**的 `value` setter（而不是 `element.value = …`）：React 会在元素实例上装一层
 * value 追踪器，直接赋值会被它认成"值没变过"，`onChange` 因此根本不触发——测试就会在
 * "改了却没反应"上白等。
 */
async function setControlValue(
  element: HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement,
  value: string,
): Promise<void> {
  const prototype =
    element.tagName === "SELECT"
      ? HTMLSelectElement.prototype
      : element.tagName === "TEXTAREA"
        ? HTMLTextAreaElement.prototype
        : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(prototype, "value")?.set;
  await act(async () => {
    if (setter) setter.call(element, value);
    else element.value = value;
    element.dispatchEvent(
      new Event(element.tagName === "SELECT" ? "change" : "input", { bubbles: true }),
    );
  });
}

async function pressKey(
  target: Element,
  key: string,
  init: KeyboardEventInit = {},
): Promise<void> {
  await act(async () => {
    target.dispatchEvent(
      new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...init }),
    );
  });
}

/** 按可见文字找一个按钮（「更多」菜单里的入口没有 data 属性可挂）。 */
function buttonByText(scope: ParentNode, text: string): HTMLButtonElement {
  const button = Array.from(scope.querySelectorAll("button")).find((item) =>
    (item.textContent ?? "").includes(text),
  );
  if (!button) throw new Error(`找不到按钮：${text}`);
  return button as HTMLButtonElement;
}

/** 候选标签按钮里的名字（去掉可能残留的空白的展示值）。 */
function suggestionNames(): string[] {
  return Array.from(container.querySelectorAll(".tag-suggestions button")).map(
    (item) => (item.textContent ?? "").trim(),
  );
}

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  counters.questionList = 0;
  counters.pageStage = 0;
  FakeEventSource.opened.length = 0;
  routes = [];
  installFetch();
  client = createQueryClient();

  frameCallbacks = [];
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
    frameCallbacks.push(() => callback(0));
    return frameCallbacks.length;
  });
  vi.stubGlobal("cancelAnimationFrame", () => {});

  Object.defineProperty(Element.prototype, "scrollTo", {
    configurable: true,
    writable: true,
    value: vi.fn(),
  });
  Object.defineProperty(Element.prototype, "setPointerCapture", {
    configurable: true,
    writable: true,
    value: vi.fn(),
  });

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

/** 每条用例都需要的旁路应答：标签词表。 */
function addTagsRoute(): void {
  addRoute("GET", "/tags", { body: [] });
}

const fakeFactory: EventSourceFactory = (url) => new FakeEventSource(url);

// ---------------------------------------------------------------------------
// 用例
// ---------------------------------------------------------------------------

describe("ReviewPage（T18 容器）", () => {
  it("SSE done → 重取审核组合，选中项 / 未保存编辑 / 滚动位置都不受影响", async () => {
    addTagsRoute();
    // 第 2 次 GET 是重取：题 1 的题干在服务端已经变了（题 2 不变）。
    addRoute("GET", `/documents/${DOC_ID}/review`, { body: payload() }, { body: payload("题干一（服务端已更新）") });

    await renderPage({ createEventSource: fakeFactory, pollIntervalMs: 60_000 });
    expect(lastSource().url).toBe(`/documents/${DOC_ID}/events`);
    expect(callsOf("GET", `/documents/${DOC_ID}/review`)).toHaveLength(1);

    // 选中第 2 题（在第 2 页）→ 当前页跟着变；再改一处**未保存**的题干。
    const items = container.querySelectorAll(".question-list-item");
    expect(items).toHaveLength(2);
    await act(async () => {
      (items[1] as HTMLElement).click();
    });
    expect(requireElement(".editor-title h2").textContent).toContain("第 2 题");
    const answerBox = requireElement<HTMLTextAreaElement>('textarea[aria-label="答案"]');
    await setControlValue(answerBox, "B（本地未保存）");
    // 编辑真的生效了（这道题变脏）——否则下面"本地版本还在"的断言会变成一句空话。
    expect(requireElement("[data-review-save]").textContent).toContain("（1）");

    const stage = requireElement(".page-stage-continuous");
    stage.scrollTop = 137;

    // `done` 到达：容器自己失效 `qk.documentReview`（`useDocumentEvents` 只失效列表与进度）。
    // 重取次数不钉死：`handleEvent` 失效的 `qk.documents()` 按前缀也命中审核组合，所以可能是
    // 1 次也可能是 2 次刷新——这里只要求"确实又打了一次审核组合"。
    const reviewGets = callsOf("GET", `/documents/${DOC_ID}/review`).length;
    await act(async () => {
      lastSource().emit("done", JSON.stringify({ seq: 9, kind: "done", document_id: DOC_ID }));
    });
    await waitFor(
      () => callsOf("GET", `/documents/${DOC_ID}/review`).length > reviewGets,
      "done 之后重取审核组合",
    );
    await flush();

    // 观察者级证据：重取确实落在 `qk.documentReview(id)` 这个 key 上。
    expect(client.getQueryState(qk.documentReview(DOC_ID))?.data).toEqual(payload("题干一（服务端已更新）"));

    // MERGE 而不是 HYDRATE：选中的还是第 2 题（HYDRATE 会跳回第 1 题、第 1 页）。
    expect(requireElement(".editor-title h2").textContent).toContain("第 2 题");
    // 脏题保留本地版本：HYDRATE 会把这里换回服务端的「B」。
    expect(requireElement<HTMLTextAreaElement>('textarea[aria-label="答案"]').value).toBe("B（本地未保存）");
    // 服务端那次改动（题 1）确实合并进来了——证明 payload 真的换了一份。
    expect(callsOf("PATCH", "/questions/q-1")).toHaveLength(0);
    // 舞台没有被重挂，滚动位置是 DOM 自己的事，MERGE 天然保留。
    expect(requireElement(".page-stage-continuous")).toBe(stage);
    expect(stage.scrollTop).toBe(137);

    // 「识别完成，正在刷新审核结果…」在重取落定后收起，不会永久挂在状态条旁边。
    await waitFor(() => queryElement("[data-sse-notice]") === null, "SSE 提示在重取后收起");
  });

  it("输入框 / 可编辑区里的 Delete 不动框选，别处按才 PUT regions", async () => {
    addTagsRoute();
    addRoute("GET", `/documents/${DOC_ID}/review`, { body: payload() });
    addRoute("PUT", "/questions/q-1/regions", { body: { questionId: "q-1", regions: [] } });

    await renderPage({ createEventSource: fakeFactory });

    // 默认选中第 1 题、当前页第 1 页 → 可编辑题框在场上（这也是后面删除能生效的前提）。
    expect(queryElement(".region-edit-box")).not.toBeNull();

    // ① 题号输入框内按 Delete：放行给浏览器，不发任何请求。
    await pressKey(requireElement('input[aria-label="题号"]'), "Delete");
    await flush();
    expect(callsOf("PUT", "/questions/q-1/regions")).toHaveLength(0);
    expect(requireElement(".editor-title h2").textContent).toContain("第 1 题");

    // ② 题干多行文本内按退格：同上。
    await pressKey(requireElement('textarea[aria-label="题干"]'), "Backspace");
    await flush();
    expect(callsOf("PUT", "/questions/q-1/regions")).toHaveLength(0);

    // ③ `[contenteditable]` 内同理（解析预览那一类可编辑区）。
    const editable = document.createElement("div");
    editable.setAttribute("contenteditable", "true");
    document.body.appendChild(editable);
    await pressKey(editable, "Delete");
    await flush();
    expect(callsOf("PUT", "/questions/q-1/regions")).toHaveLength(0);
    editable.remove();

    // ④ 别处按 Delete：删掉当前页（第 1 页）那段框选 → 只剩第 2 页那段。
    await pressKey(document.body, "Delete");
    await waitFor(() => callsOf("PUT", "/questions/q-1/regions").length === 1, "落库删除框选");
    expect(callsOf("PUT", "/questions/q-1/regions")[0]?.body).toEqual({
      regions: [{ bbox: REGION_3, pageId: "p-2", pageNumber: 2 }],
    });
    // 没有顺手发一条题目 PATCH（删除只走 regions 端点）。
    expect(callsOf("PATCH", "/questions/q-1")).toHaveLength(0);
  });

  it("采纳全部只发一条 POST /questions/batch-update，updates 逐题异构", async () => {
    addTagsRoute();
    addRoute("GET", `/documents/${DOC_ID}/review`, { body: payload() });
    addRoute("POST", "/questions/batch-update", { body: { updated: 2 } });
    vi.stubGlobal("confirm", () => true);

    await renderPage({ createEventSource: fakeFactory });

    await act(async () => {
      requireElement('[data-batch-adopt="text"]').click();
    });
    await waitFor(() => callsOf("POST", "/questions/batch-update").length === 1, "批量落库");
    await flush();

    const batch = callsOf("POST", "/questions/batch-update");
    expect(batch).toHaveLength(1);
    expect(batch[0]?.body).toEqual({
      updates: [
        { questionId: "q-1", answer: "C" },
        { questionId: "q-2", stem: "题干二（文字层）" },
      ],
    });
    // R22：绝不退化成 N 条单题 PATCH。
    expect(callsOf("PATCH", "/questions/q-1")).toHaveLength(0);
    expect(callsOf("PATCH", "/questions/q-2")).toHaveLength(0);
  });

  it("拖拽一帧（PATCH_BOX）不重渲染 QuestionList，但重渲染 PageStage", async () => {
    addTagsRoute();
    addRoute("GET", `/documents/${DOC_ID}/review`, { body: payload() });

    await renderPage({ createEventSource: fakeFactory });
    expect(counters.questionList).toBeGreaterThan(0);
    expect(counters.pageStage).toBeGreaterThan(0);
    const listAfterMount = counters.questionList;

    stubPageRect();
    // 在第一题的可编辑框上按下（move 手势）→ START_DRAG。
    await act(async () => {
      requireElement(".region-edit-box").dispatchEvent(
        pointerEvent("pointerdown", { clientX: 100, clientY: 100 }),
      );
    });

    // 第一帧会把这道题标脏、标调整（`PATCH_BOX` 往两个集合里 `addId`）——数据真的变了，
    // 列表**应该**跟着更新一次。基准因此放在第一帧之后：这条用例钉的是"拖拽的每一帧都重渲染
    // 整个列表"这个性能 bug，不是"任何一次数据变化都不许重渲染"。
    await act(async () => {
      requireElement(".exam-page").dispatchEvent(
        pointerEvent("pointermove", { clientX: 140, clientY: 100 }),
      );
    });
    await act(async () => {
      flushFrames();
    });

    const listBefore = counters.questionList;
    const stageBefore = counters.pageStage;
    // 反"空断言"护栏：这一帧的数据真的变了（标脏 + 标调整），列表就该重渲染一次。如果这里也
    // 没涨，说明计数器根本没在数，"下一帧不涨"就毫无意义了。
    expect(listBefore).toBeGreaterThan(listAfterMount);

    // 再拖两帧：右移 80px / 800 = +10%、+15%（宽 84 → x 被钳在 16%）。
    for (const clientX of [180, 220]) {
      await act(async () => {
        requireElement(".exam-page").dispatchEvent(pointerEvent("pointermove", { clientX, clientY: 100 }));
      });
      await act(async () => {
        flushFrames();
      });
    }

    // 框确实一帧一帧在动（证明确实派发了 PATCH_BOX，而不是"没变化所以没渲染"）。
    expect(requireElement(".region-edit-box").style.left).toBe("16%");
    // 几何差异被投影抹平 → data context 连对象身份都不换 → 列表一个字节都没重渲染。
    expect(counters.questionList).toBe(listBefore);
    // 视图侧必须每帧跟着画新框。
    expect(counters.pageStage - stageBefore).toBeGreaterThanOrEqual(2);
  });

  it("分节改名与换节各自通过自己的端点落库", async () => {
    addTagsRoute();
    addRoute("GET", `/documents/${DOC_ID}/review`, { body: payload() });
    addRoute("PATCH", `/documents/${DOC_ID}/sections/s-1`, { body: {} });
    addRoute("PATCH", "/questions/q-1", { body: {} });

    await renderPage({ createEventSource: fakeFactory });

    // 改名（分节在本阶段没有脏标记，靠 `wrappedDispatch` 攒起来、点保存时发）。
    await setControlValue(
      requireElement<HTMLInputElement>('.question-list-group[data-section-id="s-1"] .section-name-input'),
      "一、单选题",
    );
    // 换节：reducer 只改 sectionId、**不标脏**，T18 在 `wrappedDispatch` 里补 `MARK_QUESTION_DIRTY`。
    await setControlValue(requireElement<HTMLSelectElement>('select[aria-label="所属分节"]'), "s-2");

    await act(async () => {
      requireElement("[data-review-save]").click();
    });
    await waitFor(
      () => callsOf("PATCH", "/questions/q-1").length === 1 && callsOf("PATCH", `/documents/${DOC_ID}/sections/s-1`).length === 1,
      "保存分节与换节",
    );

    expect(callsOf("PATCH", `/documents/${DOC_ID}/sections/s-1`)[0]?.body).toEqual({
      label: "一、单选题",
      subject: "数学",
      isQuestionSection: true,
    });
    // 换节必须落库——不补 MARK_QUESTION_DIRTY 的话这条 PATCH 根本不会出现。
    expect(callsOf("PATCH", "/questions/q-1")[0]?.body).toEqual({ sectionId: "s-2" });
    // 只发一条单题 PATCH（没有借机发批量）。
    expect(callsOf("POST", "/questions/batch-update")).toHaveLength(0);
  });

  it("入库 409 review_not_ready 渲染就绪提示条的行，而不是一句通用错误", async () => {
    addTagsRoute();
    addRoute("GET", `/documents/${DOC_ID}/review`, { body: payload() });
    addRoute("POST", `/documents/${DOC_ID}/approve`, {
      status: 409,
      body: {
        type: "about:blank",
        title: "review_not_ready",
        status: 409,
        code: "review_not_ready",
        detail: "还有 1 处题号非法、2 页缺失，无法入库",
        instance: `/documents/${DOC_ID}/approve`,
        requestId: "req-1",
        retryable: false,
        extra: {
          failureCode: "missing_pages",
          missingPageNumbers: [3, 7],
          invalidNumbers: [{ number: "5-1", questionId: "q-2", sectionId: "s-1" }],
        },
      },
    });

    await renderPage({ createEventSource: fakeFactory });

    await act(async () => {
      requireElement("[data-review-approve]").click();
    });
    await waitFor(() => queryElement(".readiness-rows") !== null, "就绪提示条");

    const missingRow = requireElement(".readiness-missing-pages");
    expect(missingRow.textContent).toContain("缺少第 3、7 页");
    const invalidRow = requireElement('[data-invalid-number="5-1"]');
    expect(invalidRow.dataset.questionId).toBe("q-2");
    expect(invalidRow.querySelector("[data-readiness-jump]")).not.toBeNull();
    // 顶栏的保存状态不能卡在"提交中"——409 是"还不能入库"，不是"正在入库"。
    expect(requireElement("[data-save-status]").dataset.saveStatus).not.toBe("saving");

    // 验收 46/47 的多行工作流：点「跳转修正」跳到该题改号，**提示条必须还在**（含缺页行与其余
    // 非法题号行）。`SELECT_QUESTION` 若顺手清掉 `lastApiError`，改完一个号提示条就整条消失，
    // 剩下的行再也回不来。
    await act(async () => {
      requireElement("[data-readiness-jump]").click();
    });
    await flush();
    expect(requireElement(".editor-title h2").textContent).toContain("第 2 题");
    expect(queryElement(".readiness-missing-pages")).not.toBeNull();
    expect(queryElement('[data-invalid-number="5-1"]')).not.toBeNull();
  });

  it("挂标签落库成功后收起脏标记（保存（1）不会永远挂着）", async () => {
    addTagsRoute();
    addRoute("GET", `/documents/${DOC_ID}/review`, { body: payload() });
    addRoute("PUT", "/questions/q-1/tags", { body: [] });

    await renderPage({ createEventSource: fakeFactory });

    const suggestion = requireElement<HTMLButtonElement>(".tag-suggestions button");
    const tagName = (suggestion.textContent ?? "").trim();
    expect(tagName.length).toBeGreaterThan(0);
    await act(async () => {
      suggestion.click();
    });

    // 标签确实走了 tags 端点（不是 PATCH）。
    await waitFor(() => callsOf("PUT", "/questions/q-1/tags").length === 1, "标签落库");
    await flush();
    expect(callsOf("PUT", "/questions/q-1/tags")[0]?.body).toEqual({ names: [tagName] });
    expect(requireElement(".tag-list").textContent).toContain(tagName);
    expect(callsOf("PATCH", "/questions/q-1")).toHaveLength(0);

    // 脏标记收起：保存按钮不再带（N）——标签不在 PATCH 差异里，旧实现里它永远清不掉。
    await waitFor(
      () => !requireElement("[data-review-save]").textContent?.includes("（"),
      "标签成功后脏标记收起",
    );
    expect(requireElement("[data-save-status]").dataset.saveStatus).toBe("saved");
  });

  it("挂标签失败：说出错误、回滚这枚标签（候选里可再点重试）、脏标记不残留", async () => {
    addTagsRoute();
    addRoute("GET", `/documents/${DOC_ID}/review`, { body: payload() });
    addRoute("PUT", "/questions/q-1/tags", {
      status: 422,
      body: {
        type: "about:blank",
        title: "invalid_tag",
        status: 422,
        code: "invalid_tag",
        detail: "标签名不合法",
        instance: "/questions/q-1/tags",
        requestId: "req-tags",
        retryable: false,
        extra: {},
      },
    });

    await renderPage({ createEventSource: fakeFactory });

    const suggestion = requireElement<HTMLButtonElement>(".tag-suggestions button");
    const tagName = (suggestion.textContent ?? "").trim();
    await act(async () => {
      suggestion.click();
    });
    await waitFor(() => queryElement("[data-tag-error]") !== null, "标签错误呈现");
    await flush();

    // 错误说出来（旧实现静默吞掉）。
    expect(requireElement("[data-tag-error]").textContent).toContain("标签名不合法");
    // 回滚：标签没有留在题上……
    expect(requireElement(".tag-list").textContent).not.toContain(tagName);
    // ……而是回到候选列表里——一个点击就是重试入口。
    expect(suggestionNames()).toContain(tagName);
    // 回滚后没有待落库改动，脏标记不残留。
    expect(requireElement("[data-review-save]").textContent).not.toContain("（");
  });

  it("模态对话框开着或带修饰键时删除键放行，裸 Delete 仍然删框选", async () => {
    addTagsRoute();
    addRoute("GET", `/documents/${DOC_ID}/review`, { body: payload() });
    addRoute("PUT", "/questions/q-1/regions", { body: { questionId: "q-1", regions: [] } });

    await renderPage({ createEventSource: fakeFactory });
    expect(queryElement(".region-edit-box")).not.toBeNull();

    // ① 带修饰键的删除不算「删掉当前框选」。
    await pressKey(document.body, "Delete", { shiftKey: true });
    await pressKey(document.body, "Backspace", { ctrlKey: true });
    await flush();
    expect(callsOf("PUT", "/questions/q-1/regions")).toHaveLength(0);

    // ② 打开只读的「试卷详情」对话框，隔着模态按 Delete：不许动当前页的框选。
    await act(async () => {
      buttonByText(requireElement(".review-more-menu"), "试卷详情").click();
    });
    await waitFor(() => queryElement('.delete-dialog[aria-label="试卷详情"]') !== null, "详情对话框");
    await pressKey(document.body, "Delete");
    await flush();
    expect(callsOf("PUT", "/questions/q-1/regions")).toHaveLength(0);

    // 关掉对话框之后，裸 Delete 照常生效（规格要求的删除还在）。
    await act(async () => {
      requireElement<HTMLButtonElement>(".delete-dialog .dialog-close").click();
    });
    await waitFor(() => queryElement(".delete-dialog") === null, "详情对话框关闭");
    await pressKey(document.body, "Delete");
    await waitFor(() => callsOf("PUT", "/questions/q-1/regions").length === 1, "裸 Delete 删除框选");
  });

  it("单题「保存并通过此题」：一条 PATCH 同时带上未保存字段与 status，脏标记随后收起", async () => {
    addTagsRoute();
    addRoute("GET", `/documents/${DOC_ID}/review`, { body: payload() });
    addRoute("PATCH", "/questions/q-1", { body: {} });

    await renderPage({ createEventSource: fakeFactory });
    // 先留一处**未保存**的题干改动——「改完直接点通过」不能把这条改动漏掉。
    await setControlValue(requireElement<HTMLTextAreaElement>('textarea[aria-label="题干"]'), "题干一（改过）");
    await flush();
    expect(requireElement("[data-review-save]").textContent).toContain("（1）");

    await act(async () => {
      requireElement("[data-review-approve-question]").click();
    });
    await waitFor(() => callsOf("PATCH", "/questions/q-1").length === 1, "单题通过落库");
    await flush();

    // 一条单题 PATCH（不是批量端点），体里既有脏字段也有服务端要清 needs_human_review 的 status。
    expect(callsOf("PATCH", "/questions/q-1")).toHaveLength(1);
    expect(callsOf("PATCH", "/questions/q-1")[0]?.body).toEqual({
      stem: "题干一（改过）",
      status: "approved",
    });
    expect(callsOf("POST", "/questions/batch-update")).toHaveLength(0);
    // 脏标记收起 + 保存态落回 saved。
    await waitFor(
      () => !requireElement("[data-review-save]").textContent?.includes("（"),
      "通过后脏标记收起",
    );
    expect(requireElement("[data-save-status]").dataset.saveStatus).toBe("saved");
    // 已在库中 → 按钮置灰（不给第二次无意义写入）。
    expect(requireElement<HTMLButtonElement>("[data-review-approve-question]").disabled).toBe(true);
  });

  it("批量「全部标记为已入库」：一次 batch-update 覆盖所有未入库题并渲染回执", async () => {
    addTagsRoute();
    addRoute("GET", `/documents/${DOC_ID}/review`, { body: payload() });
    addRoute("POST", "/questions/batch-update", { body: { updatedCount: 2 } });
    vi.stubGlobal("confirm", () => true);

    await renderPage({ createEventSource: fakeFactory });

    await act(async () => {
      requireElement("[data-more-approve-all]").click();
    });
    await waitFor(() => callsOf("POST", "/questions/batch-update").length === 1, "批量入库");
    await flush();

    expect(callsOf("POST", "/questions/batch-update")).toHaveLength(1);
    expect(callsOf("POST", "/questions/batch-update")[0]?.body).toEqual({
      updates: [
        { questionId: "q-1", status: "approved" },
        { questionId: "q-2", status: "approved" },
      ],
    });
    // R22：绝不退化成 N 条单题 PATCH。
    expect(callsOf("PATCH", "/questions/q-1")).toHaveLength(0);
    expect(callsOf("PATCH", "/questions/q-2")).toHaveLength(0);
    await waitFor(() => queryElement("[data-bulk-notice]") !== null, "批量回执渲染");
    expect(requireElement("[data-bulk-notice]").textContent).toContain("已将 2 道题标记为已入库");
  });

  it("批量移出题库后渲染 reducer 算好的回执（bulk.notice 不再是死状态）", async () => {
    addTagsRoute();
    const withApproved = payload();
    firstQuestionOf(withApproved).status = "approved";
    addRoute("GET", `/documents/${DOC_ID}/review`, { body: withApproved });
    addRoute("POST", "/questions/batch-update", { body: { updatedCount: 1 } });
    vi.stubGlobal("confirm", () => true);

    await renderPage({ createEventSource: fakeFactory });

    await act(async () => {
      requireElement("[data-more-remove-all]").click();
    });
    await waitFor(() => queryElement("[data-bulk-notice]") !== null, "批量回执渲染");
    expect(requireElement("[data-bulk-notice]").textContent).toContain("已将 1 道题移出题库");
    // 走的是批量端点（R22），不是逐题 PATCH。
    expect(callsOf("POST", "/questions/batch-update")).toHaveLength(1);
  });

  it("手动补题把该节的第一个缺号预填进输入框（验收 27 在题号空缺处插入）", async () => {
    addTagsRoute();
    const withGap = payload();
    firstSectionOf(withGap).missingNumbers = [3, 4];
    addRoute("GET", `/documents/${DOC_ID}/review`, { body: withGap });
    const promptSpy = vi.fn((_message?: string, _defaultValue?: string) => null as string | null);
    vi.stubGlobal("prompt", promptSpy);

    await renderPage({ createEventSource: fakeFactory });
    await act(async () => {
      requireElement("[data-review-manual-insert]").click();
    });

    expect(promptSpy).toHaveBeenCalledTimes(1);
    expect(promptSpy.mock.calls[0]?.[1]).toBe("3");
  });
});
