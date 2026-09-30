// @vitest-environment happy-dom
/**
 * 打印页容器（docs/rebuild/12 Task 13）的集成契约——Approach B：真 `createQueryClient()` + 全局打桩的
 * `fetch` + `createMemoryRouter`/`RouterProvider`（照 `features/bank/BankPage.test.tsx` 的手法）：
 *
 * 1. 学生卷 / 解析卷请求分别带 `variant=student`/`variant=answers`；
 * 2. 数据到达后等题图 `load` 事件才 `window.print()`（先断言未调用、派发 `load` 后断言调用一次）；
 * 3. `?autoprint=0` 时即使图片加载完也不调用 `window.print`；
 * 4. 有图片 `error` 时不调用 `window.print`，工具条给出「N 张题图加载失败」提示；
 * 5. `document.title` 按变体加「（解析卷）」；
 * 6. 页面里没有壳（无 `nav`）；
 * 7. 「重新打印」先 `refetch()` 拿新签名、新图片 `load` 后才再次 `window.print()`。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, type ReactElement } from "react";
import { createMemoryRouter, RouterProvider } from "react-router";
import { QueryClientProvider, type QueryClient } from "@tanstack/react-query";

import { createQueryClient } from "@jianti/api-client";
import { presetByKey } from "@jianti/domain";

import { buttonByText, click, createMount, flush, type Mounted } from "../settings/shared/domTestUtils";
import { makePrintAsset, makePrintData, makePrintItem, makeSettings, type PaperPrintData } from "./paperFixtures";
import { PrintPage } from "./PrintPage";

// ---------------------------------------------------------------------------
// fetch 打桩（照 BankPage.test.tsx：按 method + pathname 路由，后注册的覆盖先注册的）
// ---------------------------------------------------------------------------

interface FetchCall {
  method: string;
  url: URL;
}

type Reply = (call: FetchCall) => Response;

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

function on(method: string, path: string, reply: Reply): void {
  routes.push({ method, path, reply });
}

function installFetch(): void {
  calls = [];
  routes = [];
  vi.stubGlobal("fetch", (input: RequestInfo | URL, init: RequestInit = {}) => {
    const url = new URL(String(input), "http://localhost");
    const method = (init.method ?? "GET").toUpperCase();
    const call: FetchCall = { method, url };
    calls.push(call);
    const route = [...routes].reverse().find((candidate) => candidate.method === method && candidate.path === url.pathname);
    if (!route) return Promise.reject(new Error(`用例没打桩这个请求：${method} ${url.pathname}${url.search}`));
    return Promise.resolve(route.reply(call));
  });
}

function printDataCalls(): FetchCall[] {
  return calls.filter((call) => call.method === "GET" && call.url.pathname === "/api/papers/p-1/print-data");
}

// ---------------------------------------------------------------------------
// 夹具：一道带一张题图的单选题，方便控制唯一那张 <img> 的 load/error
// ---------------------------------------------------------------------------

const IMAGE_URL = "https://files.example/q-1.png";

function printData(over: Partial<PaperPrintData> = {}): PaperPrintData {
  return makePrintData({
    id: "p-1",
    title: "初中数学练习卷",
    items: [
      makePrintItem({
        questionId: "q-1",
        assets: [makePrintAsset({ id: "a-1", role: "question", url: IMAGE_URL })],
      }),
    ],
    ...over,
  });
}

// ---------------------------------------------------------------------------
// 挂载
// ---------------------------------------------------------------------------

let mounted: Mounted;
let client: QueryClient;
let printSpy: ReturnType<typeof vi.fn>;

function harness(entry: string): ReactElement {
  const router = createMemoryRouter(
    [
      { path: "/papers/:paperId/print", element: <PrintPage variant="student" /> },
      { path: "/papers/:paperId/print/answers", element: <PrintPage variant="answers" /> },
      { path: "/papers", element: <div>卷库</div> },
    ],
    { initialEntries: [entry] },
  );
  return (
    <QueryClientProvider client={client}>
      <RouterProvider router={router} />
    </QueryClientProvider>
  );
}

async function waitFor(predicate: () => boolean, label: string): Promise<void> {
  for (let attempt = 0; attempt < 80; attempt += 1) {
    if (predicate()) return;
    await flush();
  }
  throw new Error(`等待超时：${label}`);
}

async function renderPage(entry = "/papers/p-1/print"): Promise<void> {
  await mounted.render(harness(entry));
  await waitFor(() => mounted.container.querySelector(".paper-print-toolbar") !== null, "打印页挂载");
  await waitFor(() => printDataCalls().length > 0, "打印数据请求已发出");
  await flush();
}

function firstImage(): HTMLImageElement | null {
  return mounted.container.querySelector<HTMLImageElement>(".paper-sheet img");
}

async function dispatch(element: Element, eventName: string): Promise<void> {
  await act(async () => {
    element.dispatchEvent(new Event(eventName));
  });
}

function toolbarText(): string {
  return mounted.container.querySelector(".paper-print-toolbar")?.textContent ?? "";
}

function linkByText(text: string): HTMLAnchorElement | undefined {
  return [...mounted.container.querySelectorAll("a")].find((a) => a.textContent?.includes(text));
}

beforeEach(() => {
  mounted = createMount();
  client = createQueryClient();
  installFetch();
  on("GET", "/api/papers/p-1/print-data", (call) =>
    jsonResponse(printData({ variant: (call.url.searchParams.get("variant") as "student" | "answers") ?? "student" })),
  );
  on("GET", "/api/paper-presets", () => jsonResponse({ presets: [] }));
  printSpy = vi.fn();
  vi.stubGlobal("print", printSpy);
});

afterEach(async () => {
  await mounted.unmount();
  client.clear();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

// ---------------------------------------------------------------------------

describe("PrintPage——请求与页面结构", () => {
  it("学生卷路由请求带 variant=student", async () => {
    await renderPage("/papers/p-1/print?autoprint=0");
    const call = printDataCalls().at(-1)!;
    expect(call.url.searchParams.get("variant")).toBe("student");
  });

  it("解析卷路由请求带 variant=answers", async () => {
    await renderPage("/papers/p-1/print/answers?autoprint=0");
    const call = printDataCalls().at(-1)!;
    expect(call.url.searchParams.get("variant")).toBe("answers");
  });

  it("页面里没有壳：不存在侧栏 nav", async () => {
    await renderPage("/papers/p-1/print?autoprint=0");
    expect(mounted.container.querySelector("nav")).toBeNull();
    expect(mounted.container.querySelector(".paper-print-root")).not.toBeNull();
  });

  it("document.title：学生卷是原标题", async () => {
    await renderPage("/papers/p-1/print?autoprint=0");
    expect(document.title).toBe("初中数学练习卷");
  });

  it("document.title：解析卷加「（解析卷）」", async () => {
    await renderPage("/papers/p-1/print/answers?autoprint=0");
    expect(document.title).toBe("初中数学练习卷（解析卷）");
  });

  it("document.title：点「返回卷库」离开打印页后恢复成进入之前的标题", async () => {
    document.title = "卷库 · 卷匠";
    await renderPage("/papers/p-1/print?autoprint=0");
    expect(document.title).toBe("初中数学练习卷");

    await click(linkByText("返回卷库"));
    await waitFor(() => mounted.container.textContent === "卷库", "已经跳转到卷库占位页");

    expect(document.title).toBe("卷库 · 卷匠");
  });
});

describe("PrintPage——自动打印", () => {
  it("数据到达后先不打印，题图 load 之后才 window.print 恰好一次", async () => {
    await renderPage("/papers/p-1/print");
    await waitFor(() => firstImage() !== null, "题图已渲染");

    expect(printSpy).not.toHaveBeenCalled();

    await dispatch(firstImage()!, "load");
    await waitFor(() => printSpy.mock.calls.length > 0, "window.print 已被调用");

    expect(printSpy).toHaveBeenCalledTimes(1);
  });

  it("?autoprint=0 时题图 load 完也不自动打印", async () => {
    await renderPage("/papers/p-1/print?autoprint=0");
    await waitFor(() => firstImage() !== null, "题图已渲染");

    await dispatch(firstImage()!, "load");
    for (let i = 0; i < 5; i += 1) await flush();

    expect(printSpy).not.toHaveBeenCalled();
  });

  it("题图 error 时不打印，工具条提示「N 张题图加载失败」", async () => {
    await renderPage("/papers/p-1/print");
    await waitFor(() => firstImage() !== null, "题图已渲染");

    await dispatch(firstImage()!, "error");
    await waitFor(() => toolbarText().includes("1 张题图加载失败，请点重新打印"), "失败提示已展示");

    expect(printSpy).not.toHaveBeenCalled();
  });

  it("等待题图加载期间点「返回卷库」离开后，题图 load 不再触发 window.print（也不再是别的页面上弹出打印框）", async () => {
    await renderPage("/papers/p-1/print");
    await waitFor(() => firstImage() !== null, "题图已渲染");
    const pendingImage = firstImage()!;

    await click(linkByText("返回卷库"));
    await waitFor(() => mounted.container.textContent === "卷库", "已经跳转到卷库占位页");

    // PrintPage 已经卸载，但事件监听器还挂在这个脱离了 DOM 树的 <img> 节点上——
    // 这正是回归要防的坑：等待流程的 continuation 不能因为图片终于 load 了就在别的页面上弹打印框。
    await dispatch(pendingImage, "load");
    for (let i = 0; i < 5; i += 1) await flush();

    expect(printSpy).not.toHaveBeenCalled();
  });
});

describe("PrintPage——重新打印", () => {
  it("点「重新打印」会 refetch 拿新签名，新题图 load 后才再次打印", async () => {
    await renderPage("/papers/p-1/print");
    await waitFor(() => firstImage() !== null, "题图已渲染");
    await dispatch(firstImage()!, "load");
    await waitFor(() => printSpy.mock.calls.length > 0, "window.print 已被调用");
    expect(printSpy).toHaveBeenCalledTimes(1);

    const NEW_IMAGE_URL = "https://files.example/q-1-resigned.png";
    routes = routes.filter((route) => !(route.method === "GET" && route.path === "/api/papers/p-1/print-data"));
    on("GET", "/api/papers/p-1/print-data", () =>
      jsonResponse(
        printData({
          variant: "student",
          items: [
            makePrintItem({
              questionId: "q-1",
              assets: [makePrintAsset({ id: "a-1", role: "question", url: NEW_IMAGE_URL })],
            }),
          ],
        }),
      ),
    );

    await click(buttonByText(mounted.container, "重新打印"));
    await waitFor(() => printDataCalls().length >= 2, "重新打印发起了第二次请求");
    await waitFor(() => firstImage()?.src === NEW_IMAGE_URL, "新题图签名已经上屏");

    await dispatch(firstImage()!, "load");
    await waitFor(() => printSpy.mock.calls.length > 1, "第二次 window.print 已被调用");

    expect(printSpy).toHaveBeenCalledTimes(2);
  });
});

describe("PrintPage——重新打印：数据没变（I-1）", () => {
  it("没有题图的卷：重取回来的数据与原来深相等（结构共享保留同一引用），点「重新打印」照样再打一次", async () => {
    routes = routes.filter((route) => !(route.method === "GET" && route.path === "/api/papers/p-1/print-data"));
    on("GET", "/api/papers/p-1/print-data", () =>
      jsonResponse(printData({ variant: "student", items: [makePrintItem({ questionId: "q-1", assets: [] })] })),
    );
    await renderPage("/papers/p-1/print");
    await waitFor(() => printSpy.mock.calls.length > 0, "首次自动打印");
    expect(printSpy).toHaveBeenCalledTimes(1);

    await click(buttonByText(mounted.container, "重新打印"));
    await waitFor(() => printDataCalls().length >= 2, "重新打印发起了第二次请求");
    await waitFor(() => printSpy.mock.calls.length > 1, "第二次 window.print 已被调用");
    expect(printSpy).toHaveBeenCalledTimes(2);
  });

  it("题图签名没变：重取后题图已加载完，点「重新打印」照样再打一次", async () => {
    await renderPage("/papers/p-1/print?autoprint=0");
    await waitFor(() => firstImage() !== null, "题图已渲染");
    const image = firstImage()!;
    Object.defineProperty(image, "complete", { value: true, configurable: true });
    Object.defineProperty(image, "naturalWidth", { value: 100, configurable: true });

    await click(buttonByText(mounted.container, "重新打印"));
    await waitFor(() => printDataCalls().length >= 2, "重新打印发起了第二次请求");
    await waitFor(() => printSpy.mock.calls.length > 0, "window.print 已被调用");
    expect(printSpy).toHaveBeenCalledTimes(1);
  });
});

describe("PrintPage——切换学生卷 / 解析卷（I-2）", () => {
  const ANSWERS_IMAGE_URL = "https://files.example/q-1-answers.png";

  beforeEach(() => {
    on("GET", "/api/papers/p-1/print-data", (call) => {
      const variant = (call.url.searchParams.get("variant") as "student" | "answers") ?? "student";
      const url = variant === "answers" ? ANSWERS_IMAGE_URL : IMAGE_URL;
      return jsonResponse(
        printData({
          variant,
          items: [makePrintItem({ questionId: "q-1", assets: [makePrintAsset({ id: "a-1", role: "question", url })] })],
        }),
      );
    });
  });

  it("学生卷等题图期间点「切到解析卷」：学生卷的等待不再打印；解析卷重新请求、题图加载完自动打印", async () => {
    await renderPage("/papers/p-1/print");
    await waitFor(() => firstImage()?.src === IMAGE_URL, "学生卷题图已渲染");
    const pendingStudentImage = firstImage()!;

    await click(linkByText("切到解析卷"));
    await waitFor(
      () => printDataCalls().some((call) => call.url.searchParams.get("variant") === "answers"),
      "解析卷请求已发出",
    );
    await waitFor(() => firstImage()?.src === ANSWERS_IMAGE_URL, "解析卷题图已渲染");
    expect(linkByText("切到学生卷")).toBeDefined();

    // 学生卷那次等待的 continuation：即使它等的图终于 load 了，也不能在解析卷页面上弹打印框。
    await dispatch(pendingStudentImage, "load");
    for (let i = 0; i < 5; i += 1) await flush();
    expect(printSpy).not.toHaveBeenCalled();

    const answersImage = firstImage()!;
    if (answersImage !== pendingStudentImage) await dispatch(answersImage, "load");
    await waitFor(() => printSpy.mock.calls.length > 0, "解析卷自动打印");
    expect(printSpy).toHaveBeenCalledTimes(1);
  });

  it("学生卷打印完再切到解析卷：解析卷同样自动打印（每个变体各自的「首次数据到达」）", async () => {
    await renderPage("/papers/p-1/print");
    await waitFor(() => firstImage() !== null, "学生卷题图已渲染");
    await dispatch(firstImage()!, "load");
    await waitFor(() => printSpy.mock.calls.length > 0, "学生卷自动打印");

    await click(linkByText("切到解析卷"));
    await waitFor(() => firstImage()?.src === ANSWERS_IMAGE_URL, "解析卷题图已渲染");
    await dispatch(firstImage()!, "load");
    await waitFor(() => printSpy.mock.calls.length > 1, "解析卷自动打印");
    expect(printSpy).toHaveBeenCalledTimes(2);
  });
});

describe("PrintPage——错误态", () => {
  it("打印数据请求失败时按 describePaperError 显示错误文案", async () => {
    routes = [];
    on("GET", "/api/papers/p-1/print-data", () =>
      jsonResponse({ type: "about:blank", title: "not_found", status: 404, code: "not_found", detail: "找不到", extra: {}, retryable: false }, 404),
    );

    await mounted.render(harness("/papers/p-1/print?autoprint=0"));
    await waitFor(() => toolbarText().includes("试卷不存在或已被删除"), "错误文案已展示");

    expect(printSpy).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// 阶段 14 D3：按试卷记录的预设版本排版
// ---------------------------------------------------------------------------

/** 课堂测试 v2：标题字号 33pt（v1 是 20pt）。 */
function quizV2(status: "published" | "retired" = "published") {
  const { key, ...definition } = presetByKey("classroom_quiz");
  return { key, version: 2, status, definition: { ...definition, style: { ...definition.style, titleSize: 33 } } };
}

function titleSize(): string {
  return mounted.container.querySelector<HTMLElement>(".paper-sheet")!.style.getPropertyValue("--paper-title-size");
}

describe("PrintPage——预设版本", () => {
  it("卷记录 v2：等预设拉回来后按 v2 排版，并且只在那之后才自动打印", async () => {
    on("GET", "/api/paper-presets", () => jsonResponse({ presets: [quizV2("retired")] }));
    on("GET", "/api/papers/p-1/print-data", () =>
      jsonResponse(printData({ settings: makeSettings({ presetKey: "classroom_quiz", presetVersion: 2 }) })),
    );
    await renderPage();
    await waitFor(() => firstImage() !== null, "卷面出现");
    expect(titleSize()).toBe("33pt");
    expect(printSpy).not.toHaveBeenCalled();
    await dispatch(firstImage()!, "load");
    await waitFor(() => printSpy.mock.calls.length === 1, "题图加载后打印");
  });

  it("卷记录 v1（或没有记录）：仍按 v1，即使已有更新的版本", async () => {
    on("GET", "/api/paper-presets", () => jsonResponse({ presets: [quizV2()] }));
    const legacy = makeSettings({ presetKey: "classroom_quiz" });
    delete legacy.presetVersion;
    on("GET", "/api/papers/p-1/print-data", () => jsonResponse(printData({ settings: legacy })));
    await renderPage("/papers/p-1/print?autoprint=0");
    await waitFor(() => firstImage() !== null, "卷面出现");
    expect(titleSize()).toBe("20pt");
  });

  it("预设拉取失败：记录 v2 的卷回落内置 v1 排版，不阻断打印页", async () => {
    on("GET", "/api/paper-presets", () =>
      ({
        ok: false,
        status: 404,
        headers: new Headers({ "content-type": "application/json" }),
        json: async () => ({ type: "about:blank", title: "x", status: 404, code: "not_found", detail: "x", extra: {}, retryable: false }),
        text: async () => "{}",
      }) as unknown as Response,
    );
    on("GET", "/api/papers/p-1/print-data", () =>
      jsonResponse(printData({ settings: makeSettings({ presetKey: "classroom_quiz", presetVersion: 2 }) })),
    );
    await renderPage("/papers/p-1/print?autoprint=0");
    await waitFor(() => firstImage() !== null, "卷面出现");
    expect(titleSize()).toBe("20pt");
  });
});
