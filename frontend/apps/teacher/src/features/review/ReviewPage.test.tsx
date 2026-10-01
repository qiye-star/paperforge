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
import { domMax } from "motion/react";
import { UiProviders } from "@jianti/ui";
import { cancelIn, confirmIn, dialogByTitle, pickOption, queryDialog } from "@jianti/ui/test-utils";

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
        subjectNeedsReview: false,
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
              { id: "r-1", pageId: "p-1", pageNumber: 1, position: 0, bbox: REGION_1, source: "manual", part: "question" },
              { id: "r-3", pageId: "p-2", pageNumber: 2, position: 1, bbox: REGION_3, source: "manual", part: "question" },
            ],
            assets: [asset({ id: "a-1", pageId: "p-1", bbox: { x: 20, y: 25, width: 15, height: 10 } })],
            tags: [],
            status: "pending",
            needsHumanReview: false,
            confidence: 0.9,
            agreement: "both_agree",
            fieldDiff: [{ field: "answer", textValue: "C", visionValue: "B", similarity: 0.4, suspicious: false }],
            sources: [],
            mergeOptOut: false,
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
            regions: [
              { id: "r-2", pageId: "p-2", pageNumber: 2, position: 0, bbox: REGION_2, source: "manual", part: "question" },
            ],
            assets: [],
            tags: [],
            status: "pending",
            needsHumanReview: false,
            confidence: 0.9,
            agreement: "both_agree",
            fieldDiff: [{ field: "stem", textValue: "题干二（文字层）", visionValue: "题干二（视觉）", similarity: 0.5, suspicious: false }],
            sources: [],
            mergeOptOut: false,
          },
        ],
      },
      {
        id: "s-2",
        label: "二、填空题",
        subject: "数学",
        ordinal: 1,
        isQuestionSection: true,
        subjectNeedsReview: false,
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

/** `entry`：起始地址（10f 的深链用例要带 `?question=`）；默认就是本卷的审核台。 */
function Harness({ props, entry }: { props?: ReviewPageProps; entry?: string }): ReactElement {
  // 09c：审核台在壳外，但 main.tsx 的 UiProviders 包着整个路由树（确认框 / 输入框 / Toast）——这里照样包一层。
  return (
    <UiProviders motionFeatures={domMax}>
      <QueryClientProvider client={client}>
        <MemoryRouter initialEntries={[entry ?? `/documents/${DOC_ID}/review`]}>
          <Routes>
            <Route path="/documents/:documentId/review" element={<ReviewPage {...props} />} />
            <Route path="/" element={createElement("div", { "data-home": true })} />
          </Routes>
        </MemoryRouter>
      </QueryClientProvider>
    </UiProviders>
  );
}

async function renderPage(props?: ReviewPageProps, entry?: string): Promise<void> {
  await act(async () => {
    root.render(createElement(Harness, { props, entry }));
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

/**
 * 点左侧列表里的题。当前这道题还没保存并通过时，审核台会先弹「这道题还没有保存并通过」——
 * 这里按「直接切换」放行，让不关心这个提示的老用例保持原意；提示本身另有专门的用例。
 */
async function pickQuestion(questionId: string): Promise<void> {
  await act(async () => {
    requireElement(`.question-list-item[data-question-id="${questionId}"]`).click();
  });
  const discard = document.body.querySelector<HTMLElement>("[data-leave-discard]");
  if (discard) {
    await act(async () => {
      discard.click();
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

/** 等 portal 出去的对话框退场卸载（rAF 被桩住了，每轮手动冲一次帧）。 */
async function waitForDialogGone(title: string): Promise<void> {
  await waitFor(() => {
    flushFrames();
    return queryDialog(title) === null;
  }, `「${title}」对话框关闭`);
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
    expect(container.querySelectorAll(".question-list-item")).toHaveLength(2);
    await pickQuestion("q-2");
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

    await renderPage({ createEventSource: fakeFactory });

    // 09c：两路批量采纳收进顶栏「采纳全部…」的小菜单，先点开菜单；确认框是「采纳全部」对话框。
    await act(async () => {
      requireElement("[data-batch-adopt-menu]").click();
    });
    await act(async () => {
      requireElement('[data-batch-adopt="text"]').click();
    });
    await confirmIn("采纳全部");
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

    // 再拖两帧：相对按下点右移 50px / 60px → x = 8 + 6.25% / 7.5%。两帧都得真的改变框——10e 起几何没变的
    // `PATCH_BOX` 是空操作（不标脏、不重渲染），拖到被钳住之后再拖就不再算一帧了。
    for (const clientX of [150, 160]) {
      await act(async () => {
        requireElement(".exam-page").dispatchEvent(pointerEvent("pointermove", { clientX, clientY: 100 }));
      });
      await act(async () => {
        flushFrames();
      });
    }

    // 框确实一帧一帧在动（证明确实派发了 PATCH_BOX，而不是"没变化所以没渲染"）。
    expect(requireElement(".region-edit-box").style.left).toBe("15.5%");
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
    await pickOption("所属分节", "二、填空题");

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
      buttonByText(requireElement(".review-more-menu:not([data-view-menu])"), "试卷详情").click();
    });
    // 09c：共用 Dialog（portal 到 body），原类名 `delete-dialog` 挂在对话框上。
    await waitFor(() => document.querySelector(".delete-dialog") === dialogByTitle("试卷详情"), "详情对话框");
    await pressKey(document.body, "Delete");
    await flush();
    expect(callsOf("PUT", "/questions/q-1/regions")).toHaveLength(0);

    // 关掉对话框之后，裸 Delete 照常生效（规格要求的删除还在）。
    await act(async () => {
      dialogByTitle("试卷详情").querySelector<HTMLButtonElement>('.ui-dialog-head [aria-label="关闭"]')!.click();
    });
    await waitForDialogGone("试卷详情");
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
    // 通过之后自动跳到下一道未通过的题（第 2 题）；回到已通过的第 1 题，按钮置灰（不给第二次无意义写入）。
    await waitFor(() => requireElement(".editor-title h2").textContent!.includes("第 2 题"), "通过后跳到第 2 题");
    await pickQuestion("q-1");
    expect(requireElement<HTMLButtonElement>("[data-review-approve-question]").disabled).toBe(true);
  });

  it("批量「全部标记为已入库」：一次 batch-update 覆盖所有未入库题并渲染回执", async () => {
    addTagsRoute();
    addRoute("GET", `/documents/${DOC_ID}/review`, { body: payload() });
    addRoute("POST", "/questions/batch-update", { body: { updatedCount: 2 } });

    await renderPage({ createEventSource: fakeFactory });

    await act(async () => {
      requireElement("[data-more-approve-all]").click();
    });
    expect(dialogByTitle("全部标记为已入库").textContent).toContain("把当前 2 道尚未入库的题目全部标记为已入库？");
    await confirmIn("全部标记为已入库");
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

    await renderPage({ createEventSource: fakeFactory });

    await act(async () => {
      requireElement("[data-more-remove-all]").click();
    });
    expect(dialogByTitle("全部移出题库").textContent).toContain("把 1 道已入库题目全部移出题库？识别内容会保留。");
    await confirmIn("全部移出题库");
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

    await renderPage({ createEventSource: fakeFactory });
    await act(async () => {
      requireElement("[data-review-manual-insert]").click();
    });

    // 09c：「手动补题」输入框（usePrompt），缺号预填为默认值；取消就不补。
    const dialog = dialogByTitle("手动补题");
    expect(dialog.textContent).toContain("新题的题号（与该节已有题号冲突会被服务端拒绝）");
    expect(dialog.querySelector<HTMLInputElement>("[data-dialog-input]")!.value).toBe("3");
    await cancelIn("手动补题");
    expect(callsOf("POST", "/questions")).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// docs/rebuild/10d §二（定位 / 键盘 / 漏题检查 / 简化）与 §四（学科待确认）
// ---------------------------------------------------------------------------

const STAGE_HEIGHT = 900;

/** happy-dom 没有布局：给舞台、包裹层、页面补上 offsetTop/offsetHeight/clientHeight（每页高 1000）。 */
function stubStageLayout(): Map<number, number> {
  const stage = requireElement(".page-stage-continuous");
  Object.defineProperty(stage, "clientHeight", { configurable: true, get: () => STAGE_HEIGHT });
  const wrapperTops = new Map<number, number>();
  let cursor = 20;
  container.querySelectorAll<HTMLElement>(".exam-page-wrap").forEach((wrapper, index) => {
    const page = wrapper.querySelector(".exam-page") as HTMLElement;
    const top = cursor;
    Object.defineProperty(wrapper, "offsetTop", { configurable: true, get: () => top });
    Object.defineProperty(page, "offsetTop", { configurable: true, get: () => 20 });
    Object.defineProperty(page, "offsetHeight", { configurable: true, get: () => 1000 });
    wrapperTops.set(index + 1, top);
    cursor += 20 + 1000 + 30;
  });
  return wrapperTops;
}

/** 框顶（第 pageNumber 页、y%）落在视口 20% 时的 scrollTop——按规格公式独立算。 */
function expectedRevealTop(wrapperTops: Map<number, number>, pageNumber: number, yPercent: number): number {
  return Math.round((wrapperTops.get(pageNumber) ?? 0) + 20 + (yPercent / 100) * 1000 - 0.2 * STAGE_HEIGHT);
}

function stageScrollTo(): ReturnType<typeof vi.fn> {
  return (Element.prototype as unknown as { scrollTo: ReturnType<typeof vi.fn> }).scrollTo;
}

function lastStageTop(): number | undefined {
  return (stageScrollTo().mock.calls.at(-1) as [ScrollToOptions] | undefined)?.[0].top;
}

function editorTitle(): string {
  return requireElement(".editor-title h2").textContent ?? "";
}

async function settleReveal(): Promise<void> {
  await act(async () => {
    flushFrames();
  });
}

describe("ReviewPage · 顶栏标题块", () => {
  it("文档名与小字行放在可收缩的标题块里，各自带完整文字的 title（窄屏被省略号截断时可看全）", async () => {
    addTagsRoute();
    addRoute("GET", `/documents/${DOC_ID}/review`, { body: payload() });
    await renderPage({ createEventSource: fakeFactory });
    const block = requireElement(".review-title .review-title-text");
    const name = block.querySelector("strong")!;
    expect(name.title).toBe(name.textContent);
    const meta = block.querySelector<HTMLElement>(".review-title-meta")!;
    expect(meta.textContent).toMatch(/^第 1 页 \/ 共 \d+ 页/);
    expect(meta.title).toBe((meta.textContent ?? "").trim());
  });
});

describe("ReviewPage · 10d 定位与反向同步", () => {
  it("左侧点题：选中 + 首段框顶滚到舞台视口 20% 处，并在那个框上播高亮", async () => {
    addTagsRoute();
    addRoute("GET", `/documents/${DOC_ID}/review`, { body: payload() });
    await renderPage({ createEventSource: fakeFactory });
    const tops = stubStageLayout();
    stageScrollTo().mockClear();

    await pickQuestion("q-2");
    await settleReveal();

    expect(editorTitle()).toContain("第 2 题");
    expect(lastStageTop()).toBe(expectedRevealTop(tops, 2, REGION_2.y));
    const pulse = requireElement("[data-reveal-pulse]");
    expect(pulse.style.top).toBe(`${REGION_2.y}%`);
    expect(pulse.closest(".exam-page")).toBe(container.querySelectorAll(".exam-page")[1]);
  });

  it("在页面上点框：选中该题、左侧列表项滚到可见，舞台不滚", async () => {
    addTagsRoute();
    addRoute("GET", `/documents/${DOC_ID}/review`, { body: payload() });
    const scrollIntoView = vi.fn();
    Object.defineProperty(Element.prototype, "scrollIntoView", {
      configurable: true,
      writable: true,
      value: scrollIntoView,
    });
    await renderPage({ createEventSource: fakeFactory });
    stageScrollTo().mockClear();
    scrollIntoView.mockClear();

    await act(async () => {
      requireElement('.question-box[data-question-id="q-2"]').click();
    });
    await settleReveal();

    expect(editorTitle()).toContain("第 2 题");
    expect(stageScrollTo()).not.toHaveBeenCalled();
    expect(scrollIntoView).toHaveBeenCalledWith({ block: "nearest" });
    expect((scrollIntoView.mock.contexts.at(-1) as HTMLElement).dataset.questionId).toBe("q-2");
    // 选中项在「已一致」折叠组里 → 组被展开，列表项真的可见。
    expect(requireElement<HTMLDetailsElement>("details.question-list-agreed").open).toBe(true);
  });
});

describe("ReviewPage · 10d 键盘（同一个 keydown 监听）", () => {
  it("↓ / ↑ 与 J / K 按列表顺序切题并定位；到头不动、不拦截按键", async () => {
    addTagsRoute();
    addRoute("GET", `/documents/${DOC_ID}/review`, { body: payload() });
    await renderPage({ createEventSource: fakeFactory });
    const tops = stubStageLayout();
    expect(editorTitle()).toContain("第 1 题");

    await pressKey(document.body, "ArrowDown");
    await settleReveal();
    expect(editorTitle()).toContain("第 2 题");
    expect(lastStageTop()).toBe(expectedRevealTop(tops, 2, REGION_2.y));

    await pressKey(document.body, "k");
    await settleReveal();
    expect(editorTitle()).toContain("第 1 题");
    await pressKey(document.body, "J");
    await settleReveal();
    expect(editorTitle()).toContain("第 2 题");

    // 已是最后一道：不切、不 preventDefault（浏览器照常处理这次方向键）。
    const atEnd = new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true });
    await act(async () => {
      document.body.dispatchEvent(atEnd);
    });
    expect(atEnd.defaultPrevented).toBe(false);
    expect(editorTitle()).toContain("第 2 题");
  });

  it("焦点在输入框 / 多行文本 / 下拉里、带修饰键、或对话框开着时，↑↓ 与 Enter 都不响应", async () => {
    addTagsRoute();
    addRoute("GET", `/documents/${DOC_ID}/review`, { body: payload() });
    addRoute("PATCH", "/questions/q-1", { body: {} });
    await renderPage({ createEventSource: fakeFactory });

    await pressKey(requireElement('input[aria-label="题号"]'), "ArrowDown");
    await pressKey(requireElement('textarea[aria-label="题干"]'), "j");
    // 09c：题型是共用 Select——焦点在它的按钮上按 ↓ 是打开列表，不是切题；Esc 收起。
    const typeSelect = container.querySelector<HTMLButtonElement>('button[aria-label="题型"]')!;
    await pressKey(typeSelect, "ArrowDown");
    await pressKey(document.activeElement ?? typeSelect, "Escape");
    flushFrames();
    await pressKey(requireElement('textarea[aria-label="答案"]'), "Enter");
    await pressKey(document.body, "ArrowDown", { shiftKey: true });
    await pressKey(document.body, "Enter", { ctrlKey: true });
    await flush();
    expect(editorTitle()).toContain("第 1 题");
    expect(callsOf("PATCH", "/questions/q-1")).toHaveLength(0);

    await act(async () => {
      buttonByText(requireElement(".review-more-menu:not([data-view-menu])"), "试卷详情").click();
    });
    await waitFor(() => queryDialog("试卷详情") !== null, "详情对话框");
    await pressKey(document.body, "ArrowDown");
    await pressKey(document.body, "Enter");
    await flush();
    expect(editorTitle()).toContain("第 1 题");
    expect(callsOf("PATCH", "/questions/q-1")).toHaveLength(0);
  });

  it("焦点在共用 Select 的按钮上（如图片用途）按 Delete / j：不删选中的题图、不切题；离开下拉后 Delete 照常删", async () => {
    addTagsRoute();
    addRoute("GET", `/documents/${DOC_ID}/review`, { body: payload() });
    addRoute("DELETE", "/questions/q-1/assets/a-1", { status: 204 });
    await renderPage({ createEventSource: fakeFactory });
    // 从画廊选中 a-1（进入图片框模式），此时裸 Delete＝删这张图。
    await act(async () => {
      requireElement('[data-asset-id="a-1"] .asset-card-hit').click();
    });

    const trigger = requireElement<HTMLButtonElement>('[data-asset-id="a-1"] [data-asset-role-select]');
    await pressKey(trigger, "Delete");
    await pressKey(trigger, "j");
    await flush();
    expect(callsOf("DELETE", "/questions/q-1/assets/a-1")).toHaveLength(0);
    expect(editorTitle()).toContain("第 1 题");

    // 对照：焦点不在下拉上时，Delete 删掉选中的题图。
    await pressKey(document.body, "Delete");
    await waitFor(() => callsOf("DELETE", "/questions/q-1/assets/a-1").length === 1, "裸 Delete 删除题图");
  });

  it("Enter：走「保存并通过此题」同一条 PATCH，成功后选中下一道未通过的题并定位", async () => {
    addTagsRoute();
    const afterApprove = payload();
    firstQuestionOf(afterApprove).status = "approved";
    addRoute("GET", `/documents/${DOC_ID}/review`, { body: payload() }, { body: afterApprove });
    addRoute("PATCH", "/questions/q-1", { body: {} });
    await renderPage({ createEventSource: fakeFactory });
    const tops = stubStageLayout();

    await pressKey(document.body, "Enter");
    await waitFor(() => callsOf("PATCH", "/questions/q-1").length === 1, "Enter 通过落库");
    await waitFor(() => editorTitle().includes("第 2 题"), "跳到下一道未通过的题");
    await settleReveal();

    expect(callsOf("PATCH", "/questions/q-1")[0]?.body).toEqual({ status: "approved" });
    expect(lastStageTop()).toBe(expectedRevealTop(tops, 2, REGION_2.y));
  });

  it("Enter 不抢聚焦在按钮上的回车（那是浏览器的点击）；列表项上的回车照样通过这道题", async () => {
    addTagsRoute();
    addRoute("GET", `/documents/${DOC_ID}/review`, { body: payload() });
    addRoute("PATCH", "/questions/q-1", { body: {} });
    await renderPage({ createEventSource: fakeFactory });

    const onSaveButton = new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true });
    await act(async () => {
      requireElement("[data-review-approve]").dispatchEvent(onSaveButton);
    });
    await flush();
    expect(onSaveButton.defaultPrevented).toBe(false);
    expect(callsOf("PATCH", "/questions/q-1")).toHaveLength(0);

    const onListItem = new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true });
    await act(async () => {
      requireElement('.question-list-item[data-question-id="q-1"]').dispatchEvent(onListItem);
    });
    await waitFor(() => callsOf("PATCH", "/questions/q-1").length === 1, "列表项上回车通过");
    // 按钮自身的点击激活被取消（否则会再选一次这道题）。
    expect(onListItem.defaultPrevented).toBe(true);
  });

  it("切题在筛选后的列表里走：「待审」筛选下跳过已通过的题", async () => {
    addTagsRoute();
    const withApproved = payload();
    firstQuestionOf(withApproved).status = "approved";
    addRoute("GET", `/documents/${DOC_ID}/review`, { body: withApproved });
    await renderPage({ createEventSource: fakeFactory });

    await act(async () => {
      requireElement('[data-list-filter="pending"]').click();
    });
    // 列表只剩 q-2；选中的 q-1 被筛掉了，↓ 从它在完整列表里的位置往下找。
    expect(Array.from(container.querySelectorAll<HTMLElement>(".question-list-item")).map((item) => item.dataset.questionId)).toEqual(["q-2"]);
    await pressKey(document.body, "ArrowDown");
    await settleReveal();
    expect(editorTitle()).toContain("第 2 题");
    await pressKey(document.body, "ArrowUp");
    await settleReveal();
    expect(editorTitle()).toContain("第 2 题");
  });
});

describe("ReviewPage · 10d 漏题检查条与编辑器简化", () => {
  it("状态行下方一行计数；点一条带 questionId 的诊断 → 选中并定位那道题", async () => {
    addTagsRoute();
    const withDiagnostics = payload();
    withDiagnostics.sectionWarnings = [{ sectionId: "s-1", missingNumbers: [3] }];
    withDiagnostics.diagnostics = [
      {
        kind: "swallowed_question",
        sectionId: "s-1",
        sectionLabel: "一、选择题",
        number: "2",
        pageNumber: 2,
        y: 12,
        text: "【答案】B",
        questionId: "q-2",
      },
    ];
    addRoute("GET", `/documents/${DOC_ID}/review`, { body: withDiagnostics });
    await renderPage({ createEventSource: fakeFactory });
    const tops = stubStageLayout();

    const toggle = requireElement("[data-missing-check-toggle]");
    expect(toggle.textContent).toBe("漏题检查：缺号 1 · 疑似吞题 1");
    // 紧跟在顶栏后面（09c：两行并成一行，状态行只在有 SSE 提示 / 批量回执时出现）。
    expect(queryElement(".review-status-row")).toBeNull();
    expect(requireElement(".review-topbar").nextElementSibling).toBe(toggle.closest(".missing-check-bar"));
    await act(async () => {
      toggle.click();
    });
    await act(async () => {
      requireElement('[data-check-item="swallowed_question"]').click();
    });
    await settleReveal();
    expect(editorTitle()).toContain("第 2 题");
    expect(lastStageTop()).toBe(expectedRevealTop(tops, 2, REGION_2.y));
    // 「有诊断」筛选里正好是这道题。
    expect(requireElement('[data-list-filter="diagnosed"]').textContent).toBe("有诊断1");
  });

  it("没有任何缺号与诊断时只写一句「未发现问题」", async () => {
    addTagsRoute();
    addRoute("GET", `/documents/${DOC_ID}/review`, { body: payload() });
    await renderPage({ createEventSource: fakeFactory });
    expect(requireElement('[data-missing-check="clear"]').textContent).toBe("漏题检查：未发现问题");
  });

  it("图片资产默认折叠；差异面板只在冲突题上默认展开", async () => {
    addTagsRoute();
    const conflictQ2 = payload();
    const q2 = firstSectionOf(conflictQ2).questions[1]!;
    q2.agreement = "conflict";
    addRoute("GET", `/documents/${DOC_ID}/review`, { body: conflictQ2 });
    await renderPage({ createEventSource: fakeFactory });

    const assets = requireElement<HTMLDetailsElement>('details[data-disclosure="assets"]');
    expect(assets.open).toBe(false);
    expect(assets.querySelector(".question-asset-gallery")).not.toBeNull();
    // q-1 两路一致（但带一条差异）→ 差异面板收起。
    expect(requireElement("[data-diff-toggle]").getAttribute("aria-expanded")).toBe("false");

    await pickQuestion("q-2");
    // q-2 冲突 → 默认展开。
    expect(requireElement("[data-diff-toggle]").getAttribute("aria-expanded")).toBe("true");
  });
});

describe("ReviewPage · 10d §四 学科待确认", () => {
  function flaggedPayload(flag = true): ReviewDocumentPayload {
    const value = payload();
    firstSectionOf(value).subjectNeedsReview = flag;
    return value;
  }

  const SECTION_REPLY = {
    id: "s-1",
    label: "一、选择题",
    subject: "数学",
    ordinal: 0,
    isQuestionSection: true,
    subjectNeedsReview: false,
    pageFrom: 1,
    pageTo: 2,
    missingNumbers: [],
  };

  it("点「学科待确认」：立即 PATCH 该节（带 subject），回执清掉徽标", async () => {
    addTagsRoute();
    addRoute("GET", `/documents/${DOC_ID}/review`, { body: flaggedPayload() }, { body: flaggedPayload(false) });
    addRoute("PATCH", `/documents/${DOC_ID}/sections/s-1`, { body: SECTION_REPLY });
    await renderPage({ createEventSource: fakeFactory });

    await act(async () => {
      requireElement('[data-section-id="s-1"] button[data-subject-review]').click();
    });
    await waitFor(() => callsOf("PATCH", `/documents/${DOC_ID}/sections/s-1`).length === 1, "确认学科");
    await waitFor(() => queryElement("[data-subject-review]") === null, "徽标消失");
    expect(callsOf("PATCH", `/documents/${DOC_ID}/sections/s-1`)[0]?.body).toEqual({
      label: "一、选择题",
      subject: "数学",
      isQuestionSection: true,
    });
    // 这一节没有残留的待发 PATCH（保存按钮旁不再提示分节未保存）。
    expect(requireElement("[data-save-status]").textContent).not.toContain("分节未保存");
  });

  it("在待确认的节上改学科下拉＝选定学科：立即 PATCH 新学科", async () => {
    addTagsRoute();
    addRoute("GET", `/documents/${DOC_ID}/review`, { body: flaggedPayload() }, { body: flaggedPayload(false) });
    addRoute("PATCH", `/documents/${DOC_ID}/sections/s-1`, { body: { ...SECTION_REPLY, subject: "物理" } });
    await renderPage({ createEventSource: fakeFactory });

    await pickOption("分节学科", "物理", requireElement('[data-section-id="s-1"]'));
    await waitFor(() => callsOf("PATCH", `/documents/${DOC_ID}/sections/s-1`).length === 1, "改学科即确认");
    expect(callsOf("PATCH", `/documents/${DOC_ID}/sections/s-1`)[0]?.body).toMatchObject({ subject: "物理" });
    await waitFor(() => queryElement("[data-subject-review]") === null, "徽标消失");
  });

  it("待确认的节只改名：保存时的 PATCH 不带 subject（改名不等于确认学科），徽标保留", async () => {
    addTagsRoute();
    addRoute("GET", `/documents/${DOC_ID}/review`, { body: flaggedPayload() });
    addRoute("PATCH", `/documents/${DOC_ID}/sections/s-1`, {
      body: { ...SECTION_REPLY, label: "一、单选题", subjectNeedsReview: true },
    });
    await renderPage({ createEventSource: fakeFactory });

    await setControlValue(
      requireElement<HTMLInputElement>('.question-list-group[data-section-id="s-1"] .section-name-input'),
      "一、单选题",
    );
    expect(callsOf("PATCH", `/documents/${DOC_ID}/sections/s-1`)).toHaveLength(0);
    await act(async () => {
      requireElement("[data-review-save]").click();
    });
    await waitFor(() => callsOf("PATCH", `/documents/${DOC_ID}/sections/s-1`).length === 1, "保存改名");
    expect(callsOf("PATCH", `/documents/${DOC_ID}/sections/s-1`)[0]?.body).toEqual({
      label: "一、单选题",
      isQuestionSection: true,
    });
    await flush();
    expect(queryElement("[data-subject-review]")).not.toBeNull();
  });
});

describe("ReviewPage · 10d §三 共用材料", () => {
  const MATERIAL_REGION: BBox = { x: 8, y: 60, width: 84, height: 20 };

  function materialOut(questionIds: string[], content = "阅读下面的材料，完成 1～2 题。") {
    return {
      id: "m-1",
      sectionId: "s-1",
      ordinal: 0,
      content,
      pageNumber: 2,
      regions: [{ pageNumber: 2, bbox: MATERIAL_REGION }],
      origin: "leading" as const,
      questionIds,
    };
  }

  function materialPayload(questionIds: string[] | null = ["q-1", "q-2"]): ReviewDocumentPayload {
    const value = payload();
    firstSectionOf(value).materials = questionIds ? [materialOut(questionIds)] : [];
    return value;
  }

  it("点材料头：右栏换成材料面板并定位到材料首段框；「返回题目」回到题目编辑器", async () => {
    addTagsRoute();
    addRoute("GET", `/documents/${DOC_ID}/review`, { body: materialPayload() });
    await renderPage({ createEventSource: fakeFactory });
    const tops = stubStageLayout();

    // 成员缩进在材料头下面。
    const members = Array.from(
      container.querySelectorAll<HTMLElement>('[data-material-id="m-1"] .question-list-item'),
    ).map((item) => item.dataset.questionId);
    expect(members).toEqual(["q-1", "q-2"]);

    await act(async () => {
      requireElement('[data-material-head="m-1"]').click();
    });
    await settleReveal();
    expect(queryElement('[data-material-editor="m-1"]')).not.toBeNull();
    expect(queryElement(".editor-title")).toBeNull();
    expect(queryElement("[data-review-approve-question]")).toBeNull();
    expect(lastStageTop()).toBe(expectedRevealTop(tops, 2, MATERIAL_REGION.y));
    // 页面上的蓝框加粗。
    expect(requireElement('.material-box[data-material-id="m-1"]').classList.contains("active")).toBe(true);

    await act(async () => {
      requireElement("[data-material-close]").click();
    });
    expect(queryElement("[data-material-editor]")).toBeNull();
    expect(editorTitle()).toContain("第 1 题");
  });

  it("保存正文 → PATCH {content}；移出成员 → PATCH 去掉它之后的完整成员表", async () => {
    addTagsRoute();
    // 每次材料写入都会失效审核组合：第 2 次 GET 在保存正文之后，第 3 次在移出之后。
    addRoute(
      "GET",
      `/documents/${DOC_ID}/review`,
      { body: materialPayload() },
      { body: materialPayload() },
      { body: materialPayload(["q-2"]) },
    );
    const patch = addRoute(
      "PATCH",
      `/documents/${DOC_ID}/materials/m-1`,
      { body: materialOut(["q-1", "q-2"], "改过的正文") },
      { body: materialOut(["q-2"], "改过的正文") },
    );
    await renderPage({ createEventSource: fakeFactory });
    await act(async () => {
      requireElement('[data-material-head="m-1"]').click();
    });

    await setControlValue(requireElement<HTMLTextAreaElement>('textarea[aria-label="材料正文"]'), "改过的正文");
    await act(async () => {
      requireElement("[data-material-save]").click();
    });
    await waitFor(() => patch.served === 1, "保存正文");
    expect(callsOf("PATCH", `/documents/${DOC_ID}/materials/m-1`)[0]?.body).toEqual({ content: "改过的正文" });

    await act(async () => {
      requireElement('[data-material-member="q-1"] [data-material-member-remove]').click();
    });
    await waitFor(() => patch.served === 2, "移出成员");
    expect(callsOf("PATCH", `/documents/${DOC_ID}/materials/m-1`)[1]?.body).toEqual({ questionIds: ["q-2"] });
    await waitFor(
      () => queryElement('[data-material-id="m-1"] .question-list-item[data-question-id="q-1"]') === null,
      "q-1 回到普通题",
    );
    // 只剩一道成员：「移出」换成「拆开」。
    expect(queryElement("[data-material-member-remove]")).toBeNull();
    expect(queryElement("[data-material-member-split]")).not.toBeNull();
  });

  it("拆开：先确认，取消就什么都不发；确认后 DELETE，材料消失、回到题目编辑器", async () => {
    addTagsRoute();
    addRoute("GET", `/documents/${DOC_ID}/review`, { body: materialPayload() }, { body: materialPayload(null) });
    addRoute("DELETE", `/documents/${DOC_ID}/materials/m-1`, { status: 204 });
    await renderPage({ createEventSource: fakeFactory });
    await act(async () => {
      requireElement('[data-material-head="m-1"]').click();
    });

    await act(async () => {
      requireElement("[data-material-split]").click();
    });
    expect(dialogByTitle("拆开共用材料").textContent).toContain("材料正文会删除");
    await cancelIn("拆开共用材料");
    await flush();
    expect(callsOf("DELETE", `/documents/${DOC_ID}/materials/m-1`)).toHaveLength(0);

    await act(async () => {
      requireElement("[data-material-split]").click();
    });
    await confirmIn("拆开共用材料");
    await waitFor(() => callsOf("DELETE", `/documents/${DOC_ID}/materials/m-1`).length === 1, "拆开");
    await waitFor(() => queryElement("[data-material-editor]") === null, "材料面板收起");
    expect(queryElement("[data-material-head]")).toBeNull();
    expect(editorTitle()).toContain("第 1 题");
  });

  it("设为共用材料：勾选同节小题 → POST（按题号顺序），新材料被选中并打开材料面板", async () => {
    addTagsRoute();
    addRoute("GET", `/documents/${DOC_ID}/review`, { body: payload() }, { body: materialPayload() });
    addRoute("POST", `/documents/${DOC_ID}/materials`, { status: 201, body: materialOut(["q-1", "q-2"], "") });
    await renderPage({ createEventSource: fakeFactory });

    await act(async () => {
      requireElement("[data-review-create-material]").click();
    });
    const panel = requireElement("[data-material-create]");
    expect(panel.textContent).toContain("设为共用材料 · 一、选择题");
    // 当前题（q-1）默认勾上；再勾 q-2。
    expect(requireElement<HTMLInputElement>('[data-material-candidate="q-1"]').checked).toBe(true);
    await act(async () => {
      requireElement('[data-material-candidate="q-2"]').click();
    });
    await act(async () => {
      requireElement("[data-material-create-submit]").click();
    });
    await waitFor(() => callsOf("POST", `/documents/${DOC_ID}/materials`).length === 1, "创建材料");
    expect(callsOf("POST", `/documents/${DOC_ID}/materials`)[0]?.body).toEqual({
      sectionId: "s-1",
      content: "",
      questionIds: ["q-1", "q-2"],
    });
    await waitFor(() => queryElement('[data-material-editor="m-1"]') !== null, "打开新材料");
    expect(queryElement("[data-material-create]")).toBeNull();
  });

  it("选中材料时：Enter / Delete 什么都不做；↓ 走到第一道成员", async () => {
    addTagsRoute();
    addRoute("GET", `/documents/${DOC_ID}/review`, { body: materialPayload() });
    addRoute("PATCH", "/questions/q-1", { body: {} });
    addRoute("PUT", "/questions/q-1/regions", { body: { questionId: "q-1", regions: [] } });
    await renderPage({ createEventSource: fakeFactory });
    await act(async () => {
      requireElement('[data-material-head="m-1"]').click();
    });

    await pressKey(document.body, "Enter");
    await pressKey(document.body, "Delete");
    await flush();
    expect(callsOf("PATCH", "/questions/q-1")).toHaveLength(0);
    expect(callsOf("PUT", "/questions/q-1/regions")).toHaveLength(0);
    expect(queryElement("[data-material-editor]")).not.toBeNull();

    await pressKey(document.body, "ArrowDown");
    await settleReveal();
    expect(queryElement("[data-material-editor]")).toBeNull();
    expect(editorTitle()).toContain("第 1 题");
  });
});

// ---------------------------------------------------------------------------
// docs/rebuild/10e §四：待绑定图片 / 答案区落库 / 连线开关 / 「没动过的框绝不 PUT」
// ---------------------------------------------------------------------------

type WireQuestion10e = ReviewDocumentPayload["sections"][number]["questions"][number];
type WireLooseImage10e = components["schemas"]["LooseImageOut"];

/** q-1 在第 1 页的自动答案区（题框下沿 44% 之下）。 */
const ANSWER_1: BBox = { x: 8, y: 46, width: 84, height: 10 };

function questionsOf(value: ReviewDocumentPayload): [WireQuestion10e, WireQuestion10e] {
  return firstSectionOf(value).questions as [WireQuestion10e, WireQuestion10e];
}

function looseImage10e(overrides: Partial<WireLooseImage10e> = {}): WireLooseImage10e {
  return {
    id: "li-1",
    pageNumber: 1,
    bbox: { x: 10, y: 60, width: 40, height: 8 },
    status: "pending",
    reason: "after_answer",
    // wire 顺序故意「上一题」在前：面板上「下一题」必须排第一。
    candidates: [
      { questionId: "q-1", sectionId: "s-1", number: "1", relation: "before", suggested: false },
      { questionId: "q-2", sectionId: "s-1", number: "2", relation: "after", suggested: true },
    ],
    boundQuestionId: null,
    boundMaterialId: null,
    boundAssetId: null,
    ...overrides,
  };
}

/** 基础夹具 + q-1 的自动答案区 + 第 1 页一张待绑定图片（带服务端的 `pending_image` 诊断）。 */
function payload10e(loose: WireLooseImage10e[] = [looseImage10e()]): ReviewDocumentPayload {
  const value = payload();
  questionsOf(value)[0].answerRegions = [{ pageNumber: 1, bbox: ANSWER_1, source: "auto_text" }];
  value.looseImages = loose;
  value.diagnostics = loose
    .filter((image) => image.status === "pending")
    .map((image) => ({
      kind: "pending_image" as const,
      sectionId: null,
      sectionLabel: null,
      number: null,
      pageNumber: image.pageNumber,
      y: image.bbox.y,
      text: "",
      questionId: null,
      looseImageId: image.id,
    }));
  return value;
}

function putRegionCalls(questionId: string): FetchCall[] {
  return callsOf("PUT", `/questions/${questionId}/regions`);
}

async function dragFrom(element: Element, from: { x: number; y: number }, to: { x: number; y: number }) {
  await act(async () => {
    element.dispatchEvent(pointerEvent("pointerdown", { clientX: from.x, clientY: from.y }));
  });
  await act(async () => {
    requireElement(".exam-page").dispatchEvent(pointerEvent("pointermove", { clientX: to.x, clientY: to.y }));
  });
  await act(async () => {
    requireElement(".exam-page").dispatchEvent(pointerEvent("pointerup", { clientX: to.x, clientY: to.y }));
  });
  await act(async () => {
    flushFrames();
  });
}

describe("ReviewPage · 10e 回归：没动过的框绝不 PUT（一次通过不能把自动框冻成 manual）", () => {
  it("跨页自动框的题：点一下编辑框（零位移 / 亚像素抖动）再 Enter 通过 → 只有 PATCH，题框与答案区都不 PUT", async () => {
    addTagsRoute();
    const value = payload10e([]);
    const [q1] = questionsOf(value);
    // 真卷上的自动框常常越出页边（x + width > 100）——`applyMove` 会把它钳回页内，这正是之前被误判成「改了」的那一下。
    q1.regions = [
      { id: "r-1", pageId: "p-1", pageNumber: 1, position: 0, bbox: { x: 7.5, y: 61.98765, width: 93, height: 39 }, source: "auto_text", part: "question" },
      { id: "r-3", pageId: "p-2", pageNumber: 2, position: 1, bbox: { x: 7.123456, y: 2.5, width: 85.5, height: 20.25 }, source: "auto_text", part: "question" },
    ];
    q1.answerRegions = [{ pageNumber: 2, bbox: { x: 7, y: 24, width: 86, height: 9 }, source: "auto_text" }];
    addRoute("GET", `/documents/${DOC_ID}/review`, { body: value });
    addRoute("PATCH", "/questions/q-1", { body: {} });
    await renderPage({ createEventSource: fakeFactory });
    stubPageRect();

    const editBox = requireElement(".region-edit-box");
    await dragFrom(editBox, { x: 100, y: 100 }, { x: 100, y: 100 });
    await dragFrom(requireElement(".region-edit-box"), { x: 100, y: 100 }, { x: 100.5, y: 100.4 });
    // 还是自动框：一次点击不算改动。
    expect(requireElement('.question-box[data-question-id="q-1"]').dataset.regionSource).toBe("auto_text");

    await pressKey(document.body, "Enter");
    await waitFor(() => callsOf("PATCH", "/questions/q-1").length === 1, "Enter 通过落库");
    await flush();
    expect(callsOf("PATCH", "/questions/q-1")[0]?.body).toEqual({ status: "approved" });
    expect(calls.filter((call) => call.method === "PUT")).toEqual([]);
  });

  it("没有框的题（视觉补报，服务端没给 region）Enter 通过 → 没有 PUT regions", async () => {
    addTagsRoute();
    const value = payload10e([]);
    const q2 = questionsOf(value)[1];
    q2.regions = [];
    q2.bbox = null;
    q2.agreement = "vision_only";
    addRoute("GET", `/documents/${DOC_ID}/review`, { body: value });
    addRoute("PATCH", "/questions/q-2", { body: {} });
    await renderPage({ createEventSource: fakeFactory });

    await pickQuestion("q-2");
    await settleReveal();
    expect(editorTitle()).toContain("第 2 题");
    await pressKey(document.body, "Enter");
    await waitFor(() => callsOf("PATCH", "/questions/q-2").length === 1, "Enter 通过落库");
    await flush();
    expect(callsOf("PATCH", "/questions/q-2")[0]?.body).toEqual({ status: "approved" });
    expect(calls.filter((call) => call.method === "PUT")).toEqual([]);
  });
});

describe("ReviewPage · 10e §四.4 答案区落库", () => {
  it("拖答案区 → 保存：只 PUT 答案区（part: answer），题框那一段不 PUT、不发题目 PATCH", async () => {
    addTagsRoute();
    addRoute("GET", `/documents/${DOC_ID}/review`, { body: payload10e([]) });
    addRoute("PUT", "/questions/q-1/regions", { body: { questionId: "q-1", part: "answer", regions: [] } });
    await renderPage({ createEventSource: fakeFactory });
    stubPageRect();

    // 下移 40px / 1000 = +4%。
    await dragFrom(requireElement('.answer-edit-box[data-answer-edit-for="q-1"]'), { x: 100, y: 100 }, { x: 100, y: 140 });
    expect(requireElement("[data-review-save]").textContent).toContain("（1）");

    await act(async () => {
      requireElement("[data-review-save]").click();
    });
    await waitFor(() => putRegionCalls("q-1").length === 1, "保存答案区");
    await flush();
    expect(putRegionCalls("q-1")).toHaveLength(1);
    const body = putRegionCalls("q-1")[0]?.body as { part: string; regions: Array<{ bbox: BBox; pageNumber: number }> };
    expect(body.part).toBe("answer");
    expect(body.regions).toHaveLength(1);
    expect(body.regions[0]?.pageNumber).toBe(1);
    expect(body.regions[0]?.bbox.y).toBeCloseTo(50);
    expect(callsOf("PATCH", "/questions/q-1")).toHaveLength(0);
    expect(requireElement("[data-review-save]").textContent).not.toContain("（1）");
  });

  it("拖答案区的第二帧起不重渲染题目列表（答案区几何同样被投影抹平）", async () => {
    addTagsRoute();
    addRoute("GET", `/documents/${DOC_ID}/review`, { body: payload10e([]) });
    await renderPage({ createEventSource: fakeFactory });
    stubPageRect();
    await act(async () => {
      requireElement(".answer-edit-box").dispatchEvent(pointerEvent("pointerdown", { clientX: 100, clientY: 100 }));
    });
    await act(async () => {
      requireElement(".exam-page").dispatchEvent(pointerEvent("pointermove", { clientX: 100, clientY: 120 }));
    });
    await act(async () => {
      flushFrames();
    });
    const listBefore = counters.questionList;
    for (const clientY of [130, 140]) {
      await act(async () => {
        requireElement(".exam-page").dispatchEvent(pointerEvent("pointermove", { clientX: 100, clientY }));
      });
      await act(async () => {
        flushFrames();
      });
    }
    expect(requireElement(".answer-edit-box").style.top).toBe("50%");
    expect(counters.questionList).toBe(listBefore);
  });

  it("选中答案区后按 Delete：PUT 空的答案区（删掉它），题框不动；在输入框里按不响应", async () => {
    addTagsRoute();
    addRoute("GET", `/documents/${DOC_ID}/review`, { body: payload10e([]) });
    addRoute("PUT", "/questions/q-1/regions", { body: { questionId: "q-1", part: "answer", regions: [] } });
    await renderPage({ createEventSource: fakeFactory });
    stubPageRect();

    // 点一下答案区＝选中它（没有位移，不算改动）。
    await dragFrom(requireElement(".answer-edit-box"), { x: 100, y: 100 }, { x: 100, y: 100 });
    expect(requireElement(".answer-edit-box").classList.contains("selected")).toBe(true);
    await pressKey(requireElement('textarea[aria-label="题干"]'), "Delete");
    await flush();
    expect(putRegionCalls("q-1")).toHaveLength(0);

    await pressKey(document.body, "Delete");
    await waitFor(() => putRegionCalls("q-1").length === 1, "删除答案区落库");
    expect(putRegionCalls("q-1")[0]?.body).toEqual({ part: "answer", regions: [] });
    expect(queryElement(".answer-edit-box")).toBeNull();
    expect(queryElement(".region-edit-box")).not.toBeNull();
  });

  it("没有答案区的题「添加答案区」：默认框紧贴题框下沿，保存时 PUT part: answer", async () => {
    addTagsRoute();
    addRoute("GET", `/documents/${DOC_ID}/review`, { body: payload10e([]) });
    addRoute("PUT", "/questions/q-2/regions", { body: { questionId: "q-2", part: "answer", regions: [] } });
    await renderPage({ createEventSource: fakeFactory });
    await pickQuestion("q-2");
    await act(async () => {
      requireElement("[data-add-answer-region]").click();
    });
    // 编辑框出现在第 2 页（q-2 的题框所在页），数字微调改的就是它。
    expect(requireElement('.answer-edit-box[data-answer-edit-for="q-2"]').closest(".exam-page")).toBe(
      container.querySelectorAll(".exam-page")[1],
    );
    expect(requireElement("[data-bbox-target]").dataset.bboxTarget).toBe("answer");

    await act(async () => {
      requireElement("[data-review-save]").click();
    });
    await waitFor(() => putRegionCalls("q-2").length === 1, "保存新答案区");
    expect(putRegionCalls("q-2")[0]?.body).toEqual({
      part: "answer",
      regions: [{ bbox: { x: 10, y: 43, width: 70, height: 12 }, pageNumber: 2 }],
    });
  });

  it("数字微调跟着实时几何走（拖完 / 连敲两次都不回弹），答案区模式下改的是答案区", async () => {
    addTagsRoute();
    addRoute("GET", `/documents/${DOC_ID}/review`, { body: payload10e([]) });
    await renderPage({ createEventSource: fakeFactory });

    await setControlValue(requireElement<HTMLInputElement>('input[aria-label="框选 X"]'), "3");
    expect(requireElement<HTMLInputElement>('input[aria-label="框选 X"]').value).toBe("3.0");
    await setControlValue(requireElement<HTMLInputElement>('input[aria-label="框选 X"]'), "5");
    expect(requireElement<HTMLInputElement>('input[aria-label="框选 X"]').value).toBe("5.0");
    expect(requireElement(".region-edit-box").style.left).toBe("5%");

    await act(async () => {
      requireElement('[data-answer-chip="1"]').click();
    });
    expect(requireElement("[data-bbox-target]").dataset.bboxTarget).toBe("answer");
    await setControlValue(requireElement<HTMLInputElement>('input[aria-label="框选 Y"]'), "48");
    expect(requireElement(".answer-edit-box").style.top).toBe("48%");
    expect(requireElement<HTMLInputElement>('input[aria-label="框选 Y"]').value).toBe("48.0");
    expect(requireElement(".region-edit-box").style.left).toBe("5%");
  });
});

describe("ReviewPage · 10e §四.1 待绑定图片", () => {
  const BOUND_TO_Q2 = looseImage10e({ status: "bound", boundQuestionId: "q-2", boundAssetId: "a-new" });

  /** 绑定之后服务端的样子：图已绑定、q-2 有了那张题图（带 URL）、诊断没了。 */
  function afterBindPayload(): ReviewDocumentPayload {
    const value = payload10e([BOUND_TO_Q2]);
    questionsOf(value)[1].assets = [
      asset({ id: "a-new", pageId: "p-1", bbox: BOUND_TO_Q2.bbox, imageUrl: "https://minio.local/a-new.jpg", source: "rendered_crop" }),
    ];
    return value;
  }

  it("点页面上的待绑定框 → 绑定面板：勾选清单（上一题起、推荐只是标记），默认勾下一题；「绑定到所选 1 题」→ 图成为该题的一张图，检查条减一", async () => {
    addTagsRoute();
    addRoute("GET", `/documents/${DOC_ID}/review`, { body: payload10e() }, { body: afterBindPayload() });
    addRoute("POST", `/documents/${DOC_ID}/loose-images/li-1/bind`, { body: BOUND_TO_Q2 });
    await renderPage({ createEventSource: fakeFactory });
    expect(requireElement("[data-missing-check-toggle]").textContent).toBe("漏题检查：待绑定图片 1");

    await act(async () => {
      requireElement('.loose-image-box[data-loose-image-id="li-1"]').click();
    });
    const panel = requireElement('[data-loose-image-panel="li-1"]');
    // 右栏换成绑定面板。
    expect(queryElement(".editor-title")).toBeNull();
    // 清单按卷面顺序：本节从「上一题」起（wire 顺序是上一题在前，面板上「推荐」挂在下一题上）。
    const rows = Array.from(panel.querySelectorAll<HTMLInputElement>("[data-loose-choice]"));
    expect(rows.map((input) => [input.dataset.looseChoice, input.closest("label")!.dataset.looseRelation, input.checked])).toEqual([
      ["q-1", "before", false],
      ["q-2", "after", true],
    ]);
    expect(rows[1]!.closest("label")!.querySelector("[data-loose-suggested]")!.textContent).toBe("推荐");
    // q-2 是本节最后一道——「再下一题」不存在，只预勾一道；没有共用材料的说明。
    const bind = panel.querySelector<HTMLButtonElement>("[data-loose-bind-selected]")!;
    expect(bind.textContent).toContain("绑定到所选 1 题");
    expect(panel.querySelector("[data-loose-material-note]")).toBeNull();

    await act(async () => {
      bind.click();
    });
    await waitFor(() => callsOf("POST", "/loose-images/li-1/bind").length === 1, "绑定");
    expect(callsOf("POST", "/loose-images/li-1/bind")[0]?.body).toEqual({ questionId: "q-2" });
    await waitFor(() => queryElement('[data-asset-id="a-new"]') !== null, "绑定建出的图出现在第 2 题的图片里");

    expect(editorTitle()).toContain("第 2 题");
    expect(queryElement("[data-loose-image-panel]")).toBeNull();
    expect(requireElement('[data-missing-check="clear"]').textContent).toBe("漏题检查：未发现问题");
    // 页面上不再画成待绑定框；它是第 2 题的一张图，画廊里有「解除绑定」而不是「删除」。
    expect(queryElement(".loose-image-box")).toBeNull();
    const card = requireElement('[data-asset-id="a-new"]');
    expect(card.querySelector('[data-asset-unbind="li-1"]')).not.toBeNull();
    expect(card.querySelector("[data-asset-remove]")).toBeNull();
    // 重取回来的服务端版本带上了 URL。
    await waitFor(() => card.ownerDocument.querySelector('[data-asset-id="a-new"] img') !== null, "重取后有缩略图");
  });

  it("「完成审核」被 pending_images 挡住：提示条列出这张图，「定位绑定」定位并打开绑定面板", async () => {
    addTagsRoute();
    addRoute("GET", `/documents/${DOC_ID}/review`, { body: payload10e() });
    addRoute("POST", `/documents/${DOC_ID}/approve`, {
      status: 409,
      body: {
        type: "about:blank",
        title: "review_not_ready",
        status: 409,
        code: "review_not_ready",
        detail: "还有 1 张图片没有绑定（第 1 页），请绑定或忽略后重试",
        instance: `/documents/${DOC_ID}/approve`,
        requestId: "req-2",
        retryable: false,
        extra: { failureCode: "pending_images", missingPageNumbers: [], invalidNumbers: [], pendingImageIds: ["li-1"] },
      },
    });
    await renderPage({ createEventSource: fakeFactory });
    stubStageLayout();
    stageScrollTo().mockClear();

    await act(async () => {
      requireElement("[data-review-approve]").click();
    });
    await waitFor(() => queryElement('[data-pending-image="li-1"]') !== null, "提示条");
    expect(requireElement('[data-pending-image="li-1"]').textContent).toContain("第 1 页 · 待绑定图片");
    await act(async () => {
      requireElement('[data-readiness-loose-jump="li-1"]').click();
    });
    await settleReveal();
    expect(queryElement('[data-loose-image-panel="li-1"]')).not.toBeNull();
    expect(stageScrollTo()).toHaveBeenCalled();
    expect(requireElement("[data-reveal-pulse]").style.top).toBe("60%");
  });

  it("漏题检查条里点「待绑定图片」→ 定位并打开绑定面板；「忽略」→ 变成已忽略、面板收起；「撤销忽略」回到待绑定", async () => {
    addTagsRoute();
    addRoute("GET", `/documents/${DOC_ID}/review`, { body: payload10e() });
    addRoute("POST", `/documents/${DOC_ID}/loose-images/li-1/ignore`, { body: looseImage10e({ status: "ignored" }) });
    addRoute("POST", `/documents/${DOC_ID}/loose-images/li-1/unbind`, { body: looseImage10e() });
    await renderPage({ createEventSource: fakeFactory });

    await act(async () => {
      requireElement("[data-missing-check-toggle]").click();
    });
    await act(async () => {
      requireElement('[data-check-item="pending_image"]').click();
    });
    await settleReveal();
    await act(async () => {
      requireElement("[data-loose-ignore]").click();
    });
    await waitFor(() => callsOf("POST", "/loose-images/li-1/ignore").length === 1, "忽略");
    await flush();
    expect(queryElement("[data-loose-image-panel]")).toBeNull();
    const box = requireElement('.loose-image-box[data-loose-image-id="li-1"]');
    expect(box.dataset.looseStatus).toBe("ignored");
    expect(box.textContent).toBe("已忽略");
    expect(requireElement('[data-missing-check="clear"]')).not.toBeNull();

    await act(async () => {
      box.click();
    });
    await act(async () => {
      buttonByText(requireElement("[data-loose-image-panel]"), "撤销忽略").click();
    });
    await waitFor(() => callsOf("POST", "/loose-images/li-1/unbind").length === 1, "撤销忽略");
    await flush();
    expect(requireElement('.loose-image-box[data-loose-image-id="li-1"]').dataset.looseStatus).toBe("pending");
    // 回到待绑定：面板换回勾选清单，预勾也回到默认（下一题）。
    expect(requireElement<HTMLInputElement>('[data-loose-image-panel] [data-loose-choice="q-2"]').checked).toBe(true);
  });

  it("题目图片里的「解除绑定」：图回到待绑定、从这道题上消失；之后保存不会去 DELETE 那张图", async () => {
    addTagsRoute();
    // q-1 的 a-1 就是从 li-b 绑过来的。
    const bound = looseImage10e({ id: "li-b", status: "bound", boundQuestionId: "q-1", boundAssetId: "a-1" });
    addRoute("GET", `/documents/${DOC_ID}/review`, { body: payload10e([bound]) });
    addRoute("POST", `/documents/${DOC_ID}/loose-images/li-b/unbind`, { body: looseImage10e({ id: "li-b" }) });
    addRoute("PATCH", "/questions/q-1", { body: {} });
    await renderPage({ createEventSource: fakeFactory });

    const card = requireElement('[data-asset-id="a-1"]');
    expect(card.querySelector("[data-asset-remove]")).toBeNull();
    await act(async () => {
      requireElement('[data-asset-unbind="li-b"]').click();
    });
    await waitFor(() => callsOf("POST", "/loose-images/li-b/unbind").length === 1, "解除绑定");
    await flush();
    // 回到待绑定：面板打开、页面上画回待绑定框；那张题图不见了。
    expect(queryElement('[data-loose-image-panel="li-b"]')).not.toBeNull();
    expect(requireElement('.loose-image-box[data-loose-image-id="li-b"]').dataset.looseStatus).toBe("pending");
    await act(async () => {
      requireElement("[data-loose-close]").click();
    });
    expect(queryElement('[data-asset-id="a-1"]')).toBeNull();

    await setControlValue(requireElement<HTMLTextAreaElement>('textarea[aria-label="题干"]'), "题干一（改过）");
    await act(async () => {
      requireElement("[data-review-save]").click();
    });
    await waitFor(() => callsOf("PATCH", "/questions/q-1").length === 1, "保存题干");
    await flush();
    expect(callsOf("PATCH", "/questions/q-1")[0]?.body).toEqual({ stem: "题干一（改过）" });
    expect(calls.filter((call) => call.method === "DELETE")).toEqual([]);
  });

  /** 服务端把 li-1 落成新建材料 m-new（成员 q-1、q-2）的图之后的样子。 */
  const BOUND_TO_MATERIAL = looseImage10e({ status: "bound", boundMaterialId: "m-new", boundAssetId: "ma-1" });

  function materialBoundPayload(): ReviewDocumentPayload {
    const value = payload10e([BOUND_TO_MATERIAL]);
    firstSectionOf(value).materials = [
      {
        id: "m-new",
        sectionId: "s-1",
        ordinal: 0,
        content: "",
        pageNumber: 1,
        regions: [],
        origin: "manual",
        questionIds: ["q-1", "q-2"],
        assets: [{ id: "ma-1", pageNumber: 1, bbox: BOUND_TO_MATERIAL.bbox, imageUrl: "https://minio.local/ma-1.jpg" }],
      },
    ];
    const [q1, q2] = questionsOf(value);
    q1.materialId = "m-new";
    q1.materialOrder = 0;
    q2.materialId = "m-new";
    q2.materialOrder = 1;
    return value;
  }

  it("勾两道题 →「绑定到所选 2 题」：一条 bind {questionIds}（卷面顺序）；新材料等重取——面板先停在已绑定，重取回来预勾成员、右侧连线连到两道题", async () => {
    addTagsRoute();
    addRoute("GET", `/documents/${DOC_ID}/review`, { body: payload10e() }, { body: materialBoundPayload() });
    addRoute("POST", `/documents/${DOC_ID}/loose-images/li-1/bind`, { body: BOUND_TO_MATERIAL });
    await renderPage({ createEventSource: fakeFactory });

    await act(async () => {
      requireElement('.loose-image-box[data-loose-image-id="li-1"]').click();
    });
    await act(async () => {
      requireElement('[data-loose-choice="q-1"]').click();
    });
    expect(requireElement("[data-loose-bind-selected]").textContent).toContain("绑定到所选 2 题");
    expect(requireElement("[data-loose-material-note]").textContent).toBe("按共用材料保存，组卷时这张图只印一次");
    await act(async () => {
      requireElement("[data-loose-bind-selected]").click();
    });
    await waitFor(() => callsOf("POST", "/loose-images/li-1/bind").length === 1, "多题绑定");
    // 不再是「先建材料、再绑」两步：一条请求，材料由服务端建。
    expect(callsOf("POST", "/loose-images/li-1/bind")[0]?.body).toEqual({ questionIds: ["q-1", "q-2"] });
    expect(callsOf("POST", `/documents/${DOC_ID}/materials`)).toHaveLength(0);

    // 重取回来：m-new 到了本地——面板重新挂载，预勾它的成员，「修改绑定」在勾选没变时禁用。
    await waitFor(() => callsOf("GET", `/documents/${DOC_ID}/review`).length === 2, "失效重取");
    await waitFor(() => queryElement('.material-asset-box[data-loose-bound-asset="li-1"]') !== null, "材料的图画出来");
    const panel = requireElement('[data-loose-image-panel="li-1"]');
    expect(panel.querySelector("[data-loose-bound-label]")!.textContent).toBe("这张图已绑定到第 1、2 题（共用材料的图）。");
    expect(
      Array.from(panel.querySelectorAll<HTMLInputElement>("[data-loose-choice]"))
        .filter((input) => input.checked)
        .map((input) => input.dataset.looseChoice),
    ).toEqual(["q-1", "q-2"]);
    const rebind = panel.querySelector<HTMLButtonElement>("[data-loose-bind-selected]")!;
    expect(rebind.textContent).toContain("修改绑定");
    expect(rebind.disabled).toBe(true);
    // 右侧题图连线连到两道成员题（q-2 在第 2 页：本页连到页底并标「↓ 第 2 页」）；面板开着 → 加粗。
    const lines = Array.from(container.querySelectorAll<SVGPolylineElement>('polyline.image-connector[data-image-connector-for="li-1"]'));
    expect(lines.map((line) => line.dataset.imageConnectorTo ?? null).sort()).toEqual([null, "q-1", "q-2"].sort());
    expect(lines.every((line) => line.getAttribute("stroke-width") === "1.5")).toBe(true);
    expect(requireElement('[data-image-connector-marker="li-1"]').textContent).toBe("↓ 第 2 页");
    // 左栏「题图绑定」跟着写出连到哪几道题。
    expect(requireElement('[data-loose-rail-item="li-1"]').textContent).toBe("第 1 页 → 第 1、2 题共用材料");
  });

  it("点页面上已绑定的图（材料的图）→ 回到绑定面板；改成只绑第 1 题 → 一条 rebind {questionId}，选中新建的题图，连线随之改变", async () => {
    addTagsRoute();
    const BOUND_TO_Q1 = looseImage10e({ status: "bound", boundQuestionId: "q-1", boundAssetId: "a-q1" });
    function reboundPayload(): ReviewDocumentPayload {
      const value = payload10e([BOUND_TO_Q1]);
      questionsOf(value)[0].assets = [
        ...(questionsOf(value)[0].assets ?? []),
        asset({ id: "a-q1", pageId: "p-1", bbox: BOUND_TO_Q1.bbox, imageUrl: "https://minio.local/a-q1.jpg", source: "rendered_crop" }),
      ];
      return value;
    }
    addRoute("GET", `/documents/${DOC_ID}/review`, { body: materialBoundPayload() }, { body: reboundPayload() });
    addRoute("POST", `/documents/${DOC_ID}/loose-images/li-1/rebind`, { body: BOUND_TO_Q1 });
    await renderPage({ createEventSource: fakeFactory });

    // 页面上的材料的图：点它打开的是绑定面板（改绑），不是材料面板。
    await act(async () => {
      requireElement('.material-asset-box[data-loose-bound-asset="li-1"]').click();
    });
    expect(queryElement("[data-material-editor]")).toBeNull();
    const panel = requireElement('[data-loose-image-panel="li-1"]');
    expect(
      Array.from(panel.querySelectorAll<HTMLInputElement>("[data-loose-choice]"))
        .filter((input) => input.checked)
        .map((input) => input.dataset.looseChoice),
    ).toEqual(["q-1", "q-2"]);
    expect(panel.querySelector("[data-loose-unbind]")!.textContent).toContain("解除绑定");

    await act(async () => {
      requireElement('[data-loose-choice="q-2"]').click();
    });
    await act(async () => {
      requireElement("[data-loose-bind-selected]").click();
    });
    await waitFor(() => callsOf("POST", "/loose-images/li-1/rebind").length === 1, "改绑");
    expect(callsOf("POST", "/loose-images/li-1/rebind")[0]?.body).toEqual({ questionId: "q-1" });
    expect(callsOf("POST", "/loose-images/li-1/bind")).toHaveLength(0);
    // 落成第 1 题的题图：选中它（右栏回到第 1 题的编辑器）。
    await waitFor(() => queryElement('[data-asset-id="a-q1"]') !== null, "改绑建出的题图出现在第 1 题的图片里");
    expect(editorTitle()).toContain("第 1 题");
    expect(queryElement("[data-loose-image-panel]")).toBeNull();
    // 重取回来：空材料没了（服务端清理的），连线只剩第 1 题。
    await waitFor(() => queryElement(".material-asset-box") === null, "空材料被清理");
    const lines = Array.from(container.querySelectorAll<SVGPolylineElement>('polyline.image-connector[data-image-connector-for="li-1"]'));
    expect(lines.map((line) => line.dataset.imageConnectorTo)).toEqual(["q-1"]);
    expect(requireElement('[data-loose-rail-item="li-1"]').textContent).toBe("第 1 页 → 第 1 题");
    // 之后的保存不会去动这张服务端建出的图。
    expect(calls.filter((call) => call.method === "DELETE")).toEqual([]);
  });

  it("左栏「题图绑定」：列出本卷待绑定图片（带待绑定数），点一条 → 舞台定位到那张图并打开绑定面板", async () => {
    addTagsRoute();
    addRoute("GET", `/documents/${DOC_ID}/review`, {
      body: payload10e([looseImage10e(), looseImage10e({ id: "li-2", pageNumber: 2, bbox: { x: 10, y: 70, width: 30, height: 6 }, status: "ignored" })]),
    });
    await renderPage({ createEventSource: fakeFactory });
    stubStageLayout();
    stageScrollTo().mockClear();

    const rail = requireElement<HTMLDetailsElement>('details[data-disclosure="loose-rail"]');
    expect(rail.open).toBe(true);
    expect(rail.querySelector("[data-loose-rail-pending]")!.textContent).toBe("1");
    expect(Array.from(rail.querySelectorAll<HTMLElement>("[data-loose-rail-item]")).map((row) => row.textContent)).toEqual([
      "第 1 页 · 待绑定",
      "第 2 页 · 已忽略",
    ]);
    await act(async () => {
      requireElement('[data-loose-rail-item="li-2"]').click();
    });
    await settleReveal();
    expect(queryElement('[data-loose-image-panel="li-2"]')).not.toBeNull();
    expect(requireElement('[data-loose-rail-item="li-2"]').classList.contains("active")).toBe(true);
    expect(stageScrollTo()).toHaveBeenCalled();
    expect(requireElement("[data-reveal-pulse]").style.top).toBe("70%");
  });

  it("拖动从待绑定图片绑过来的题图：连线逐帧跟随，题目列表（含「题图绑定」）不跟着重渲染", async () => {
    addTagsRoute();
    const bound = looseImage10e({ id: "li-b", status: "bound", boundQuestionId: "q-1", boundAssetId: "a-1" });
    addRoute("GET", `/documents/${DOC_ID}/review`, { body: payload10e([bound]) });
    await renderPage({ createEventSource: fakeFactory });
    stubPageRect();
    // 从画廊选中那张图（页面上点它是回到绑定面板）→ 页面上是它的编辑框。
    await act(async () => {
      requireElement('[data-asset-id="a-1"] .asset-card-hit').click();
    });
    const editBox = requireElement(".exam-page.current .asset-box:not(.asset-box-passive)");
    await act(async () => {
      editBox.dispatchEvent(pointerEvent("pointerdown", { clientX: 100, clientY: 100 }));
    });
    await act(async () => {
      requireElement(".exam-page").dispatchEvent(pointerEvent("pointermove", { clientX: 100, clientY: 140 }));
    });
    await act(async () => {
      flushFrames();
    });
    const listBefore = counters.questionList;
    const line = () => requireElement<SVGElement>('polyline.image-connector[data-image-connector-for="li-b"]').getAttribute("points");
    const before = line();
    await act(async () => {
      requireElement(".exam-page").dispatchEvent(pointerEvent("pointermove", { clientX: 100, clientY: 160 }));
    });
    await act(async () => {
      flushFrames();
    });
    expect(line()).not.toBe(before);
    expect(counters.questionList).toBe(listBefore);
  });
});

describe("ReviewPage · 10e §八.2.4 右栏排版（决策 39）", () => {
  it("选中有差异的题：双路差异在右栏最上方（冲突题默认展开），其后才是操作条与编辑器；没有差异的题从操作条开始", async () => {
    addTagsRoute();
    const value = payload();
    firstSectionOf(value).questions[1]!.agreement = "conflict";
    firstSectionOf(value).questions[1]!.fieldDiff = [];
    firstSectionOf(value).questions[0]!.agreement = "conflict";
    addRoute("GET", `/documents/${DOC_ID}/review`, { body: value });
    await renderPage({ createEventSource: fakeFactory });

    const column = requireElement(".editor-column");
    expect(column.firstElementChild!.classList.contains("diff-panel")).toBe(true);
    expect(requireElement("[data-diff-toggle]").getAttribute("aria-expanded")).toBe("true");
    const order = Array.from(column.children).map((child) => child.className.split(" ")[0]);
    expect(order.indexOf("diff-panel")).toBeLessThan(order.indexOf("editor-column-actions"));
    expect(order.indexOf("editor-column-actions")).toBeLessThan(order.indexOf("editor-panel"));

    await pickQuestion("q-2");
    expect(column.querySelector(".diff-panel")).toBeNull();
    expect(column.firstElementChild!.classList.contains("editor-column-actions")).toBe(true);
  });
});

describe("ReviewPage · 10e §四.3 视图菜单「显示连线」", () => {
  afterEach(() => {
    try {
      localStorage.clear();
    } catch {
      // 某条用例把 localStorage 换成了会抛错的桩——清不了就算了。
    }
  });

  it("默认开；关掉后连线消失并只记在本机，重新打开审核台仍是关", async () => {
    addTagsRoute();
    addRoute("GET", `/documents/${DOC_ID}/review`, { body: payload10e([]) });
    await renderPage({ createEventSource: fakeFactory });
    const toggle = requireElement<HTMLInputElement>("[data-view-connectors]");
    expect(toggle.checked).toBe(true);
    expect(queryElement("svg.answer-connectors")).not.toBeNull();

    await act(async () => {
      toggle.click();
    });
    expect(queryElement("svg.answer-connectors")).toBeNull();
    expect(localStorage.getItem("jianti.review.showConnectors")).toBe("0");

    await act(async () => {
      root.unmount();
    });
    root = createRoot(container);
    client = createQueryClient();
    await renderPage({ createEventSource: fakeFactory });
    expect(requireElement<HTMLInputElement>("[data-view-connectors]").checked).toBe(false);
    expect(queryElement("svg.answer-connectors")).toBeNull();
  });

  it("localStorage 读写都抛错：审核台照常打开（默认开），切换只在本次生效", async () => {
    vi.stubGlobal("localStorage", {
      getItem: () => {
        throw new Error("SecurityError");
      },
      setItem: () => {
        throw new Error("SecurityError");
      },
      clear: () => {
        throw new Error("SecurityError");
      },
    });
    addTagsRoute();
    addRoute("GET", `/documents/${DOC_ID}/review`, { body: payload10e([]) });
    await renderPage({ createEventSource: fakeFactory });
    expect(queryElement("svg.answer-connectors")).not.toBeNull();
    await act(async () => {
      requireElement<HTMLInputElement>("[data-view-connectors]").click();
    });
    expect(queryElement("svg.answer-connectors")).toBeNull();
  });
});

describe("ReviewPage · 回归：「完成审核并入库」卡在先保存（选项差异是 [key, content] 二元组）", () => {
  /** q-1 的选项有一条双路差异——线上形状与 08b `crossvalidate` 的比较形态一致：二元组数组。 */
  function payloadWithOptionsDiff(): ReviewDocumentPayload {
    const value = payload();
    const q1 = firstQuestionOf(value);
    q1.options = [
      { key: "A", content: "A" },
      { key: "B", content: "B" },
    ];
    q1.agreement = "conflict";
    q1.fieldDiff = [
      {
        field: "options",
        textValue: [
          ["A", ""],
          ["B", "乙"],
        ],
        visionValue: [
          ["A", "A"],
          ["B", "B"],
        ],
        similarity: 0,
        suspicious: false,
      },
    ];
    return value;
  }

  it("采纳文字层的选项后入库：先保存的 PATCH 里 options 是 {key, content} 对象，随后真的发出 approve", async () => {
    addTagsRoute();
    addRoute("GET", `/documents/${DOC_ID}/review`, { body: payloadWithOptionsDiff() });
    addRoute("PATCH", "/questions/q-1", { body: {} });
    addRoute("POST", `/documents/${DOC_ID}/approve`, { body: { documentId: DOC_ID, status: "complete" } });

    await renderPage({ createEventSource: fakeFactory });
    await act(async () => {
      requireElement('[data-field="options"] [data-diff-action="text"]').click();
    });
    await act(async () => {
      requireElement("[data-review-approve]").click();
    });
    await waitFor(() => callsOf("POST", `/documents/${DOC_ID}/approve`).length === 1, "入库请求");

    expect(callsOf("PATCH", "/questions/q-1")[0]?.body).toEqual({
      options: [
        { key: "A", content: "" },
        { key: "B", content: "乙" },
      ],
    });
  });

  it("入库前的保存被 422 拒绝：点名是第几题没保存、说明入库没有进行，不发 approve", async () => {
    addTagsRoute();
    addRoute("GET", `/documents/${DOC_ID}/review`, { body: payloadWithOptionsDiff() });
    addRoute("PATCH", "/questions/q-1", {
      status: 422,
      body: {
        type: "about:blank",
        title: "请求参数不合法",
        status: 422,
        code: "validation_failed",
        detail: "请求参数不合法",
        instance: "/questions/q-1",
        requestId: "req-422",
        retryable: false,
        extra: { errors: [{ type: "model_attributes_type", loc: ["body", "options", 0], msg: "x" }] },
      },
    });
    addRoute("POST", `/documents/${DOC_ID}/approve`, { body: { documentId: DOC_ID, status: "complete" } });

    await renderPage({ createEventSource: fakeFactory });
    await act(async () => {
      requireElement('[data-field="options"] [data-diff-action="vision"]').click();
    });
    await act(async () => {
      requireElement("[data-review-approve]").click();
    });
    await waitFor(() => requireElement("[data-save-status]").dataset.saveStatus === "error", "保存失败");

    const status = requireElement("[data-save-status]").textContent ?? "";
    expect(status).toContain("第 1 题没能保存");
    expect(status).toContain("入库没有进行");
    expect(callsOf("POST", `/documents/${DOC_ID}/approve`)).toHaveLength(0);
  });
});


// ---------------------------------------------------------------------------
// docs/rebuild/10f §五、§六：深链 ?question=、同一道题合并显示
// ---------------------------------------------------------------------------

describe("ReviewPage · 10f 深链与同一道题合并显示", () => {
  /** 本地 2026-09-27 10:49 对应的 UTC 串——文案断言与运行机器的时区无关。 */
  const LOCAL_1049 = new Date(2026, 8, 27, 10, 49).toISOString();

  type WireQuestionOut = components["schemas"]["QuestionOut"];
  type WireSource = components["schemas"]["QuestionSourceOut"];
  type WireMerge = components["schemas"]["QuestionMergeOut"];

  function mergeSource(questionId: string, documentId: string, number: string): WireSource {
    return {
      questionId,
      documentId,
      documentName: "2021答案.pdf",
      sectionLabel: "数学部分",
      number,
      uploadedAt: LOCAL_1049,
      sourceRemoved: false,
      origin: "original",
      generatedFrom: null,
      hasAnswer: true,
    };
  }

  /** 第 `index` 道题入库后会并进 `documentId` 的 `questionId`。 */
  function withTarget(value: ReviewDocumentPayload, index: number, documentId = "doc-old", questionId = "q-old") {
    firstSectionOf(value).questions[index]!.mergeTarget = {
      questionId,
      source: mergeSource(questionId, documentId, "11"),
      hasAnswer: true,
      displayAfterMerge: "existing",
    };
    return value;
  }

  /** 第 2 题已在题库的合并组里（非主版本，主版本是 doc-old 的 q-old）。 */
  const GROUP: WireMerge = { groupId: "g-1", mainQuestionId: "q-old", isMain: false, pinned: false, answersDisagree: true };

  function mergedPayload(merge: WireMerge | null = GROUP, optOut = false): ReviewDocumentPayload {
    const value = payload();
    const q2 = firstSectionOf(value).questions[1]!;
    q2.status = "approved";
    q2.sources = merge
      ? [mergeSource("q-old", "doc-old", "2"), mergeSource("q-2", DOC_ID, "2")]
      : [mergeSource("q-2", DOC_ID, "2")];
    q2.merge = merge;
    q2.mergeOptOut = optOut;
    return value;
  }

  /** 一道题的 `QuestionOut` 回执（审核组合的题是它的超集）。 */
  function receiptOf(value: ReviewDocumentPayload, index: number): WireQuestionOut {
    return { ...firstSectionOf(value).questions[index]! };
  }

  function mergeBadge(questionId: string): Element | null {
    return queryElement(`.question-list-item[data-question-id="${questionId}"] [data-merge-badge]`);
  }

  it("深链 ?question=：审核组合加载完就选中那道题并即时定位（框顶在视口 20% 处 + 高亮）", async () => {
    addTagsRoute();
    addRoute("GET", `/documents/${DOC_ID}/review`, { body: payload() });
    await renderPage({ createEventSource: fakeFactory }, `/documents/${DOC_ID}/review?question=q-2`);
    const tops = stubStageLayout();
    await settleReveal();

    expect(editorTitle()).toContain("第 2 题");
    expect(lastStageTop()).toBe(expectedRevealTop(tops, 2, REGION_2.y));
    expect((stageScrollTo().mock.calls.at(-1) as [ScrollToOptions])[0].behavior).toBe("auto");
    expect(requireElement("[data-reveal-pulse]").closest(".exam-page")).toBe(container.querySelectorAll(".exam-page")[1]);
    expect(requireElement('.question-list-item[data-question-id="q-2"]').classList.contains("active")).toBe(true);
  });

  it("深链指向这份文档里没有的题：忽略参数，照旧从第 1 题开始、不定位", async () => {
    addTagsRoute();
    addRoute("GET", `/documents/${DOC_ID}/review`, { body: payload() });
    await renderPage({ createEventSource: fakeFactory }, `/documents/${DOC_ID}/review?question=q-elsewhere`);
    stubStageLayout();
    await settleReveal();

    expect(editorTitle()).toContain("第 1 题");
    expect(queryElement("[data-reveal-pulse]")).toBeNull();
  });

  it("入库后合并：列表「合并」、右栏差异面板之后一行 §六 原句；「不是同一道题」确认后 POST opt-out，提示改写、选中项不动、重取", async () => {
    addTagsRoute();
    const after = payload();
    firstQuestionOf(after).mergeOptOut = true;
    addRoute("GET", `/documents/${DOC_ID}/review`, { body: withTarget(payload(), 0) }, { body: after });
    addRoute("POST", "/questions/q-1/merge/opt-out", { body: receiptOf(after, 0) });
    await renderPage({ createEventSource: fakeFactory });

    expect(mergeBadge("q-1")!.textContent).toBe("合并");
    expect(mergeBadge("q-2")).toBeNull();
    const notice = requireElement('[data-merge-notice="target"]');
    expect(notice.querySelector(".merge-notice-line")!.textContent).toBe(
      "题库里已有同一道题（《2021答案》· 数学部分 · 第 11 题，9月27日 10:49 上传），入库后合并显示",
    );
    expect(notice.querySelector("a")!.getAttribute("href")).toBe("/documents/doc-old/review?question=q-old");
    const order = Array.from(requireElement(".editor-column").children).map((child) => child.className.split(" ")[0]);
    expect(order.indexOf("diff-panel")).toBeLessThan(order.indexOf("merge-notice"));
    expect(order.indexOf("merge-notice")).toBeLessThan(order.indexOf("editor-column-actions"));

    // 不能撤销，先确认；取消就什么都不发。
    await act(async () => {
      requireElement("[data-merge-opt-out]").click();
    });
    expect(dialogByTitle("不是同一道题").textContent).toContain(
      "标为不是同一道题？入库后它单独成卡，以后也不再自动合并（不能撤销）。",
    );
    await cancelIn("不是同一道题");
    await flush();
    expect(callsOf("POST", "/questions/q-1/merge/opt-out")).toHaveLength(0);

    const reviewGets = callsOf("GET", `/documents/${DOC_ID}/review`).length;
    await act(async () => {
      requireElement("[data-merge-opt-out]").click();
    });
    await confirmIn("不是同一道题");
    await waitFor(() => queryElement('[data-merge-notice="opt-out"]') !== null, "提示换成「已标为不是同一道题」");
    expect(callsOf("POST", "/questions/q-1/merge/opt-out")).toHaveLength(1);
    expect(callsOf("POST", "/questions/q-1/merge/opt-out")[0]?.body).toBeUndefined();
    expect(requireElement('[data-merge-notice="opt-out"]').textContent).toBe("已标为不是同一道题，不会自动合并");
    expect(mergeBadge("q-1")).toBeNull();
    expect(requireElement("[data-save-status]").textContent).toBe("已标为不是同一道题");
    await waitFor(() => callsOf("GET", `/documents/${DOC_ID}/review`).length > reviewGets, "重取审核组合");
    await flush();
    expect(editorTitle()).toContain("第 1 题");
    expect(requireElement('[data-merge-notice="opt-out"]')).not.toBeNull();
  });

  it("已合并：「另见」列出其他来源；「设为主版本」→ POST merge/main 后写「本题是主版本」；「拆开」确认后 POST opt-out", async () => {
    addTagsRoute();
    const main: WireMerge = { ...GROUP, mainQuestionId: "q-2", isMain: true, pinned: true };
    addRoute(
      "GET",
      `/documents/${DOC_ID}/review`,
      { body: mergedPayload() },
      { body: mergedPayload(main) },
      { body: mergedPayload(null, true) },
    );
    addRoute("POST", "/questions/q-2/merge/main", { body: receiptOf(mergedPayload(main), 1) });
    addRoute("POST", "/questions/q-2/merge/opt-out", { body: receiptOf(mergedPayload(null, true), 1) });
    await renderPage({ createEventSource: fakeFactory });
    await pickQuestion("q-2");

    expect(mergeBadge("q-2")!.textContent).toBe("已合并");
    const notice = requireElement('[data-merge-notice="merged"]');
    expect(notice.querySelector(".merge-notice-line")!.textContent).toBe("已在题库合并显示，另见：");
    const links = Array.from(notice.querySelectorAll<HTMLAnchorElement>(".merge-notice-sources a"));
    expect(links.map((link) => link.textContent)).toEqual(["2021答案 · 数学部分 · 第 2 题"]);
    expect(links[0]!.getAttribute("href")).toBe("/documents/doc-old/review?question=q-old");
    expect(requireElement("[data-merge-answers-disagree]").textContent).toBe("各来源答案不一致");

    await act(async () => {
      requireElement("[data-merge-set-main]").click();
    });
    await waitFor(() => queryElement("[data-merge-is-main]") !== null, "换成主版本");
    expect(callsOf("POST", "/questions/q-2/merge/main")).toHaveLength(1);
    expect(queryElement("[data-merge-set-main]")).toBeNull();

    await act(async () => {
      requireElement("[data-merge-split]").click();
    });
    expect(dialogByTitle("拆开合并卡片").textContent).toContain("把这道题从题库的合并卡片里拆出来？");
    await confirmIn("拆开合并卡片");
    await waitFor(() => queryElement('[data-merge-notice="opt-out"]') !== null, "拆开之后");
    expect(callsOf("POST", "/questions/q-2/merge/opt-out")).toHaveLength(1);
    expect(mergeBadge("q-2")).toBeNull();
    expect(editorTitle()).toContain("第 2 题");
  });

  it("「设为主版本」遇到 409 conflict（题已不在组里）：顶栏说出来，并重取审核组合", async () => {
    addTagsRoute();
    addRoute("GET", `/documents/${DOC_ID}/review`, { body: mergedPayload() }, { body: mergedPayload(null) });
    addRoute("POST", "/questions/q-2/merge/main", {
      status: 409,
      body: {
        type: "about:blank",
        title: "conflict",
        status: 409,
        code: "conflict",
        detail: "这道题不在合并组里",
        extra: {},
        retryable: false,
      },
    });
    await renderPage({ createEventSource: fakeFactory });
    await pickQuestion("q-2");
    const reviewGets = callsOf("GET", `/documents/${DOC_ID}/review`).length;

    await act(async () => {
      requireElement("[data-merge-set-main]").click();
    });
    await waitFor(() => requireElement("[data-save-status]").dataset.saveStatus === "error", "顶栏报错");
    expect(requireElement("[data-save-status]").textContent).toBe("这道题不在合并组里");
    await waitFor(() => callsOf("GET", `/documents/${DOC_ID}/review`).length > reviewGets, "按 conflict 重取");
    await waitFor(() => queryElement("[data-merge-notice]") === null, "重取回来它已不在组里");
    expect(callsOf("POST", "/questions/q-2/merge/main")).toHaveLength(1);
  });

  it("漏题检查条「入库后合并 N 题」只是提示：点它定位到那道题；不挡入库，「完成审核并入库」照常 POST approve", async () => {
    addTagsRoute();
    addRoute("GET", `/documents/${DOC_ID}/review`, { body: withTarget(payload(), 1) });
    addRoute("POST", `/documents/${DOC_ID}/approve`, { body: { documentId: DOC_ID, status: "complete" } });
    await renderPage({ createEventSource: fakeFactory });
    const tops = stubStageLayout();

    const toggle = requireElement("[data-missing-check-toggle]");
    expect(toggle.textContent).toBe("漏题检查：未发现问题 · 入库后合并 1 题");
    await act(async () => {
      toggle.click();
    });
    await act(async () => {
      requireElement('[data-check-item="merge"]').click();
    });
    await settleReveal();
    expect(editorTitle()).toContain("第 2 题");
    expect(lastStageTop()).toBe(expectedRevealTop(tops, 2, REGION_2.y));

    await act(async () => {
      requireElement("[data-review-approve]").click();
    });
    await waitFor(() => callsOf("POST", `/documents/${DOC_ID}/approve`).length === 1, "入库请求照常发出");
    await flush();
    expect(queryElement(".review-readiness-banner")).toBeNull();
    expect(requireElement("[data-save-status]").textContent).toBe("已完成审核并入库");
  });

  it("点来源：站内打开那份原卷的审核台并选中那道题；有未保存的改动时先问，取消就留在原地", async () => {
    addTagsRoute();
    addRoute("GET", `/documents/${DOC_ID}/review`, { body: withTarget(payload(), 0, "doc-2", "q-2") });
    const other = payload();
    other.document = { ...other.document, id: "doc-2", name: "2021答案.pdf" };
    addRoute("GET", "/documents/doc-2/review", { body: other });
    await renderPage({ createEventSource: fakeFactory });

    await setControlValue(requireElement<HTMLTextAreaElement>('textarea[aria-label="答案"]'), "改了还没保存");
    await act(async () => {
      requireElement('a[data-merge-source="q-2"]').click();
    });
    expect(dialogByTitle("打开另一份原卷").textContent).toContain(
      "还有未保存的改动，打开另一份原卷会丢掉它们。仍然打开？",
    );
    await cancelIn("打开另一份原卷");
    await flush();
    expect(callsOf("GET", "/documents/doc-2/review")).toHaveLength(0);
    expect(requireElement(".review-title strong").textContent).toBe("2020年数学.pdf");

    await act(async () => {
      requireElement('a[data-merge-source="q-2"]').click();
    });
    await confirmIn("打开另一份原卷");
    await waitFor(() => callsOf("GET", "/documents/doc-2/review").length === 1, "打开另一份原卷");
    await waitFor(
      () => (queryElement(".editor-title h2")?.textContent ?? "").includes("第 2 题"),
      "那一份的这道题被选中",
    );
    expect(requireElement(".review-title strong").textContent).toBe("2021答案.pdf");
  });
});

// ---------------------------------------------------------------------------
// 保存并通过后自动跳下一题 / 离开未通过的题先提示 / 「采纳全部」要有反应
// ---------------------------------------------------------------------------

describe("ReviewPage · 保存并通过后自动跳到下一题", () => {
  it("点「保存并通过此题」→ 落库成功后选中下一道未通过的题", async () => {
    addTagsRoute();
    addRoute("GET", `/documents/${DOC_ID}/review`, { body: payload() });
    addRoute("PATCH", "/questions/q-1", { body: {} });
    await renderPage({ createEventSource: fakeFactory });
    expect(requireElement(".editor-title h2").textContent).toContain("第 1 题");

    await act(async () => {
      requireElement("[data-review-approve-question]").click();
    });
    await waitFor(() => callsOf("PATCH", "/questions/q-1").length === 1, "单题通过落库");
    await waitFor(() => requireElement(".editor-title h2").textContent!.includes("第 2 题"), "通过后跳到第 2 题");
    expect(requireElement('.question-list-item[data-question-id="q-2"]').classList.contains("active")).toBe(true);
  });

  it("落库失败时停在原题上，不替教师跳", async () => {
    addTagsRoute();
    addRoute("GET", `/documents/${DOC_ID}/review`, { body: payload() });
    addRoute("PATCH", "/questions/q-1", { status: 500, body: { code: "internal_error", detail: "boom", status: 500 } });
    await renderPage({ createEventSource: fakeFactory });

    await act(async () => {
      requireElement("[data-review-approve-question]").click();
    });
    await waitFor(() => callsOf("PATCH", "/questions/q-1").length >= 1, "尝试落库");
    await flush();
    expect(requireElement(".editor-title h2").textContent).toContain("第 1 题");
  });
});

describe("ReviewPage · 离开一道没保存并通过的题", () => {
  const leaveDialog = () => document.body.querySelector<HTMLElement>(".leave-question-dialog");
  const clickQ2 = async () => {
    await act(async () => {
      requireElement('.question-list-item[data-question-id="q-2"]').click();
    });
  };
  const press = async (selector: string) => {
    await act(async () => {
      document.body.querySelector<HTMLElement>(selector)!.click();
    });
  };

  it("上一题还没通过：点别的题先弹提示，不直接切走；「留在这题」什么都不发生", async () => {
    addTagsRoute();
    addRoute("GET", `/documents/${DOC_ID}/review`, { body: payload() });
    await renderPage({ createEventSource: fakeFactory });

    await clickQ2();
    expect(leaveDialog()).not.toBeNull();
    expect(leaveDialog()!.textContent).toContain("第 1 题");
    expect(leaveDialog()!.textContent).toContain("还没有通过审核");
    expect(requireElement(".editor-title h2").textContent).toContain("第 1 题");

    await press("[data-leave-stay]");
    await flush();
    expect(leaveDialog()).toBeNull();
    expect(requireElement(".editor-title h2").textContent).toContain("第 1 题");
    expect(calls.filter((c) => c.method === "PATCH")).toHaveLength(0);
  });

  it("有未保存的修改时，提示里说明「有未保存的修改」", async () => {
    addTagsRoute();
    addRoute("GET", `/documents/${DOC_ID}/review`, { body: payload() });
    await renderPage({ createEventSource: fakeFactory });
    await setControlValue(requireElement<HTMLTextAreaElement>('textarea[aria-label="题干"]'), "题干一（改过）");
    await flush();

    await clickQ2();
    expect(leaveDialog()!.textContent).toContain("有未保存的修改");
  });

  it("「直接切换」：去点的那道题，不发任何保存请求，修改仍留在草稿里", async () => {
    addTagsRoute();
    addRoute("GET", `/documents/${DOC_ID}/review`, { body: payload() });
    await renderPage({ createEventSource: fakeFactory });
    await setControlValue(requireElement<HTMLTextAreaElement>('textarea[aria-label="题干"]'), "题干一（改过）");
    await flush();

    await clickQ2();
    await press("[data-leave-discard]");
    await flush();
    expect(requireElement(".editor-title h2").textContent).toContain("第 2 题");
    expect(calls.filter((c) => c.method === "PATCH")).toHaveLength(0);
    // 第 1 题的修改没丢：顶栏仍显示 1 道未保存。
    expect(requireElement("[data-review-save]").textContent).toContain("（1）");
  });

  it("「保存并通过」：这道题带着修改落库并通过，成功后再切到点的那道题", async () => {
    addTagsRoute();
    addRoute("GET", `/documents/${DOC_ID}/review`, { body: payload() });
    addRoute("PATCH", "/questions/q-1", { body: {} });
    await renderPage({ createEventSource: fakeFactory });
    await setControlValue(requireElement<HTMLTextAreaElement>('textarea[aria-label="题干"]'), "题干一（改过）");
    await flush();

    await clickQ2();
    await press("[data-leave-save]");
    await waitFor(() => callsOf("PATCH", "/questions/q-1").length === 1, "保存并通过落库");
    expect(callsOf("PATCH", "/questions/q-1")[0]?.body).toEqual({ stem: "题干一（改过）", status: "approved" });
    await waitFor(() => requireElement(".editor-title h2").textContent!.includes("第 2 题"), "落库后切到第 2 题");
    expect(leaveDialog()).toBeNull();
  });

  it("保存失败：留在原题上（错误贴在编辑器），不切走", async () => {
    addTagsRoute();
    addRoute("GET", `/documents/${DOC_ID}/review`, { body: payload() });
    addRoute("PATCH", "/questions/q-1", { status: 500, body: { code: "internal_error", detail: "boom", status: 500 } });
    await renderPage({ createEventSource: fakeFactory });

    await clickQ2();
    await press("[data-leave-save]");
    await waitFor(() => callsOf("PATCH", "/questions/q-1").length >= 1, "尝试落库");
    await flush();
    expect(leaveDialog()).toBeNull();
    expect(requireElement(".editor-title h2").textContent).toContain("第 1 题");
  });

  it("上一题已通过且没有未保存修改：照旧直接切，不打扰", async () => {
    addTagsRoute();
    addRoute("GET", `/documents/${DOC_ID}/review`, { body: payload() });
    addRoute("PATCH", "/questions/q-1", { body: {} });
    await renderPage({ createEventSource: fakeFactory });

    // 先通过第 1 题（自动跳到第 2 题），再点回第 1 题（此时第 2 题没通过 → 弹提示，放行）。
    await act(async () => {
      requireElement("[data-review-approve-question]").click();
    });
    await waitFor(() => requireElement(".editor-title h2").textContent!.includes("第 2 题"), "通过后跳到第 2 题");
    await pickQuestion("q-1");
    expect(requireElement(".editor-title h2").textContent).toContain("第 1 题");

    // 现在站在已通过的第 1 题上，点第 2 题：不应该有提示。
    await clickQ2();
    expect(leaveDialog()).toBeNull();
    expect(requireElement(".editor-title h2").textContent).toContain("第 2 题");
  });
});

describe("ReviewPage · 「采纳全部」要有反应", () => {
  it("采纳后弹提示，说明采纳了几道题几处差异，并提醒还没保存", async () => {
    addTagsRoute();
    addRoute("GET", `/documents/${DOC_ID}/review`, { body: payload() });
    await renderPage({ createEventSource: fakeFactory });

    await act(async () => {
      requireElement("[data-batch-adopt-menu]").click();
    });
    await act(async () => {
      requireElement('[data-batch-adopt="vision"]').click();
    });
    await confirmIn("采纳全部");
    await flush();
    const text = document.body.textContent ?? "";
    expect(text).toContain("已采纳「视觉」");
    expect(text).toContain("还没保存");
    // 草稿已改：顶栏有未保存标记。
    expect(requireElement("[data-review-save]").textContent).toContain("（");
  });

  it("什么都没有可采纳时也说一声，而不是毫无反应", async () => {
    addTagsRoute();
    const value = payload();
    for (const section of value.sections) for (const q of section.questions) q.fieldDiff = [];
    addRoute("GET", `/documents/${DOC_ID}/review`, { body: value });
    await renderPage({ createEventSource: fakeFactory });

    await act(async () => {
      requireElement("[data-batch-adopt-menu]").click();
    });
    await act(async () => {
      requireElement('[data-batch-adopt="vision"]').click();
    });
    await confirmIn("采纳全部");
    await flush();
    expect(document.body.textContent).toContain("没有待处理的差异可以采纳");
  });
});
