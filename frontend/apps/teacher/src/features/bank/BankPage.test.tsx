// @vitest-environment happy-dom
/**
 * 题库页容器（Task 12）的集成契约——Approach B：真 `createQueryClient()` + 全局打桩的 `fetch` +
 * `MemoryRouter initialEntries={["/bank?q=函数&page=2"]}`，整页挂载真子组件（`FolderTree`/`SearchBar`/
 * `QuestionGrid`/`QuestionCard`/`SelectionBar`/`SelectionBasket`/`TeacherProfileDialog`），断言的都是
 * 请求形状、地址栏与用户看得到的东西：
 *
 * 1. 首屏请求带上 URL 里的 `q=函数&page=2`（外加教学范围与默认 pageSize），挂载本身不多发请求；
 * 2. **快速输入 5 个字只发 1 次请求**（fake timers 推进 220 ms），且输入用 replace、`page` 随之消失；
 * 3. 改题型后 URL 的 `page` 消失；筛选用 push，「后退」回到上一个筛选；
 * 4. 被新筛选取代的上一次请求被 abort（`signal.aborted`）；
 * 5. 新建文件夹 → 失效 → 重新请求：**文件夹与它的计数只来自重新请求的总览**（中间不做任何本地插入/加减）；
 * 6. 批量删除成功后头部统计在重新请求回来之前**不变**（没有本地减法），回来后是服务端的新数字；
 *    `question_referenced` 显示映射后的文案；
 * 7. 「选中整组」把不在本页的成员经 `/questions/approved?ids=…` 取回、按材料顺序进选题篮；选择跨页保留；
 * 8. 合并卡片的「拆开」打 opt-out 端点并重新请求总览；「生成变式」为那张卡片打开变式对话框（Task 16），采用成功后
 *    给页面提示并重新请求总览、关闭 / 放弃后清掉来源；来源题从数据里消失时，**只在对话框还没发出请求时**卸载它——
 *    生成中 / 审阅中重新拉取丢了这张卡片，对话框留着、同一个键继续；删除了这道题则无论阶段都清掉；教学画像保存后关弹窗、给提示；
 * 9. 选择清空后选题篮抽屉收起（下次选题只出现右下角触发器）；换筛选后请求失败时保留上次的结果、给出
 *    「重试」「回到全部题目」，后者回到不带参数的 `/bank`；**换教学范围后失败不拿旧范围的结果顶上**（整页错误态）。
 *
 * 09c 迁移：挂载改 `createUiMount`（带 UiProviders）；`query` 查整个 document（Sheet / Dialog / Toast 挂在 body）；
 * 原生下拉 → `pickOption`；`window.prompt / confirm` 桩 → `submitPrompt / confirmIn`；成功提示从 `.bank-notice[role=status]`
 * 挪到 Toast（`.ui-toasts`）；选题篮遮罩 `.question-basket-backdrop` → `.ui-sheet-scrim`；列表 / 平铺切换从 `BulkActions`
 * 搬到这里（页头 `SegmentedControl`）；新增年级筛选与页头标题。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, type ReactElement } from "react";
import { MemoryRouter, Route, Routes, useLocation, useNavigate, type NavigateFunction } from "react-router";
import { QueryClientProvider, type QueryClient } from "@tanstack/react-query";

import { createQueryClient, type BankOverview, type components } from "@jianti/api-client";
import { EducationScopeProvider, useEducationScope } from "@jianti/ui";

import {
  $body,
  cancelIn,
  confirmIn,
  createUiMount,
  expectSelectValue,
  flushMotion,
  keyOn,
  pickOption,
  queryDialog,
  readOptions,
  submitPrompt,
  typeValue,
  type UiMounted,
} from "@jianti/ui/test-utils";

import { buttonByText, click, typeInto } from "../settings/shared/domTestUtils";
import { makeFolder, makeQuestion } from "./bankFixtures";
import { BankPage } from "./BankPage";
import { OPT_OUT_CONFIRM_TITLE } from "./QuestionCard";
import { DELETE_CONFIRM_TITLE } from "./SelectionBar";

type QuestionSourceOut = components["schemas"]["QuestionSourceOut"];

// ---------------------------------------------------------------------------
// fetch 打桩：按 `method + pathname` 路由，后注册的覆盖先注册的
// ---------------------------------------------------------------------------

interface FetchCall {
  method: string;
  url: URL;
  body: unknown;
  signal: AbortSignal | undefined;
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

function problem(status: number, code: string, detail = "服务端文案"): Response {
  return jsonResponse({ type: "about:blank", title: code, status, code, detail, extra: {}, retryable: false }, status);
}

function on(method: string, path: string, reply: Reply): void {
  routes.push({ method, path, reply });
}

/** 路径以 `*` 结尾时按前缀匹配（按幂等键轮询的地址里有随机键）。 */
function pathMatches(pattern: string, pathname: string): boolean {
  return pattern.endsWith("*") ? pathname.startsWith(pattern.slice(0, -1)) : pattern === pathname;
}

function installFetch(): void {
  calls = [];
  routes = [];
  vi.stubGlobal("fetch", (input: RequestInfo | URL, init: RequestInit = {}) => {
    const url = new URL(String(input), "http://localhost");
    const method = (init.method ?? "GET").toUpperCase();
    const body = typeof init.body === "string" ? (JSON.parse(init.body) as unknown) : undefined;
    const call: FetchCall = { method, url, body, signal: init.signal ?? undefined };
    calls.push(call);
    const route = [...routes].reverse().find((candidate) => candidate.method === method && pathMatches(candidate.path, url.pathname));
    if (!route) return Promise.reject(new Error(`用例没打桩这个请求：${method} ${url.pathname}${url.search}`));
    return Promise.resolve(route.reply(call));
  });
}

function overviewCalls(): FetchCall[] {
  return calls.filter((call) => call.method === "GET" && call.url.pathname === "/api/bank/overview");
}

function callsTo(method: string, path: string): FetchCall[] {
  return calls.filter((call) => call.method === method && call.url.pathname === path);
}

/** 挂起直到被 abort——被取消时照真 `fetch` 的样子以 `AbortError` 拒绝。 */
function pendingUntilAbort(call: FetchCall): Promise<Response> {
  return new Promise((_resolve, reject) => {
    call.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
  });
}

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((settle) => {
    resolve = settle;
  });
  return { promise, resolve };
}

// ---------------------------------------------------------------------------
// 夹具
// ---------------------------------------------------------------------------

function overview(over: Partial<BankOverview> = {}): BankOverview {
  return {
    items: [makeQuestion({ id: "q-1", stem: "第一题" })],
    pagination: { page: 1, pageCount: 1, pageSize: 30, total: 1 },
    stats: { approved: 12, papers: 3, total: 12, withAssets: 4 },
    tags: [],
    sources: [],
    folders: [],
    facets: { grades: [], regions: [], textbooks: [] },
    profile: { region: "全国", textbook: "人教版", grades: [] },
    ...over,
  };
}

function source(questionId: string, documentName: string): QuestionSourceOut {
  return {
    documentId: `doc-${questionId}`,
    documentName,
    hasAnswer: true,
    number: "1",
    questionId,
    sectionLabel: "一、选择题",
    sourceRemoved: false,
    origin: "original",
    generatedFrom: null,
    uploadedAt: "2026-09-20T08:00:00Z",
  };
}

// ---------------------------------------------------------------------------
// 挂载
// ---------------------------------------------------------------------------

let mounted: UiMounted;
let client: QueryClient;
let currentSearch = "";
let navigateTo: NavigateFunction | null = null;
let setScopeSubject: ((value: string) => void) | null = null;

function LocationProbe(): null {
  currentSearch = useLocation().search;
  navigateTo = useNavigate();
  return null;
}

/** 外壳侧栏的教学范围切换器：AppShell 常驻、BankPage 不会因此重新挂载，只是 `useEducationScope()` 的值变了。 */
function ScopeProbe(): null {
  setScopeSubject = useEducationScope().setSubject;
  return null;
}

function Harness({ entry, withScope = false }: { entry: string | string[]; withScope?: boolean }): ReactElement {
  const page = (
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={Array.isArray(entry) ? entry : [entry]}>
        <Routes>
          <Route
            path="/bank"
            element={
              <>
                <BankPage />
                <LocationProbe />
                {withScope ? <ScopeProbe /> : null}
              </>
            }
          />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>
  );
  return withScope ? <EducationScopeProvider>{page}</EducationScopeProvider> : page;
}

/** 查整个 document：选题篮（Sheet）、对话框、Toast 都挂在 body 上。 */
function query<T extends Element = HTMLElement>(selector: string): T | null {
  return document.querySelector<T>(selector);
}

function toastText(): string {
  return $body(".ui-toasts")?.textContent ?? "";
}

function currentParams(): URLSearchParams {
  return new URLSearchParams(currentSearch);
}

function toolbar(): HTMLElement {
  return query(".bank-toolbar")!;
}

function searchInput(): HTMLInputElement | null {
  return query<HTMLInputElement>(".bank-toolbar .search-box input");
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

/** fake timers 下的等待：每一轮推进 10 ms（React Query 的通知走 `setTimeout(0)`，也被接管了）。 */
async function waitForFake(predicate: () => boolean, label: string): Promise<void> {
  for (let attempt = 0; attempt < 80; attempt += 1) {
    if (predicate()) return;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10);
    });
  }
  throw new Error(`等待超时：${label}`);
}

async function renderPage(entry = "/bank?q=函数&page=2"): Promise<void> {
  await mounted.render(<Harness entry={entry} />);
  await waitFor(() => query(".bank-explorer") !== null, "题库页挂载");
}

beforeEach(() => {
  mounted = createUiMount();
  client = createQueryClient();
  currentSearch = "";
  navigateTo = null;
  installFetch();
  on("GET", "/api/bank/overview", () => jsonResponse(overview()));
});

afterEach(async () => {
  await mounted.unmount();
  setScopeSubject = null;
  window.localStorage.clear(); // EducationScopeProvider 把切换过的学科写进了 localStorage
  client.clear();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

// ---------------------------------------------------------------------------
// 检索状态进 URL、防抖与取消
// ---------------------------------------------------------------------------

describe("BankPage——检索状态进 URL", () => {
  it("首屏请求带 q=函数&page=2，外加教学范围与默认 pageSize；头部是服务端的统计", async () => {
    await renderPage();

    expect(overviewCalls()).toHaveLength(1);
    const params = overviewCalls()[0]!.url.searchParams;
    expect(params.get("q")).toBe("函数");
    expect(params.get("page")).toBe("2");
    expect(params.get("subject")).toBe("数学");
    expect(params.get("stage")).toBe("middle");
    expect(params.get("pageSize")).toBe("30");
    expect(searchInput()?.value).toBe("函数");
    expect(query(".bank-summary")?.textContent).toBe("12 道已入库4 道含图3 份试卷");
  });

  it("快速输入 5 个字只发 1 次请求（220 ms 防抖）；输入改 URL 用的是 replace，page 随之消失", async () => {
    vi.useFakeTimers();
    await mounted.render(<Harness entry="/bank?q=函数&page=2" />);
    await waitForFake(() => query(".bank-explorer") !== null, "题库页挂载");
    // 挂载后防抖定时器走完也不多发请求（防抖值等于 URL 里的 q）。
    await act(async () => {
      await vi.advanceTimersByTimeAsync(300);
    });
    expect(overviewCalls()).toHaveLength(1);

    for (const value of ["函数的", "函数的单", "函数的单调", "函数的单调性", "函数的单调性质"]) {
      await typeInto(searchInput(), value);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(50);
      });
    }
    // 最后一个字之后才过去 50 ms：还没发。
    expect(overviewCalls()).toHaveLength(1);
    expect(currentParams().get("q")).toBe("函数");

    await act(async () => {
      await vi.advanceTimersByTimeAsync(220);
    });
    await waitForFake(() => overviewCalls().length === 2, "防抖后的第 2 次请求");
    await act(async () => {
      await vi.advanceTimersByTimeAsync(500);
    });

    expect(overviewCalls()).toHaveLength(2);
    const params = overviewCalls()[1]!.url.searchParams;
    expect(params.get("q")).toBe("函数的单调性质");
    expect(params.get("page")).toBe("1");
    expect(currentParams().get("q")).toBe("函数的单调性质");
    expect(currentParams().has("page")).toBe(false);
    expect(searchInput()?.value).toBe("函数的单调性质");

    // replace：地址栏历史里没有堆出 5 条，「后退」直接离开这个唯一的条目（MemoryRouter 停在原地）。
    await act(async () => {
      void navigateTo?.(-1);
    });
    expect(currentParams().get("q")).toBe("函数的单调性质");
  });

  it("改题型后 URL 的 page 消失、q 保留；筛选用 push，「后退」回到上一个筛选并同步回下拉框", async () => {
    await renderPage();

    await pickOption("题型", "单选题", toolbar());
    await waitFor(() => overviewCalls().length === 2, "改题型后的请求");

    expect(currentParams().get("type")).toBe("single");
    expect(currentParams().get("q")).toBe("函数");
    expect(currentParams().has("page")).toBe(false);
    const params = overviewCalls()[1]!.url.searchParams;
    expect(params.get("type")).toBe("single");
    expect(params.get("page")).toBe("1");

    await act(async () => {
      void navigateTo?.(-1);
    });
    await waitFor(() => currentParams().get("page") === "2", "后退到上一个筛选");
    expect(currentParams().has("type")).toBe(false);
    expectSelectValue("题型", "全部", toolbar());
    expect(searchInput()?.value).toBe("函数");
  });

  it("地址栏被外部改了 q（前进/后退）：输入框跟着 URL 走，防抖不会把旧输入写回去", async () => {
    await renderPage("/bank?q=函数");

    await act(async () => {
      void navigateTo?.("/bank?q=三角");
    });
    await waitFor(() => searchInput()?.value === "三角", "输入框跟上前进后的 q");

    await act(async () => {
      void navigateTo?.(-1);
    });
    await waitFor(() => searchInput()?.value === "函数", "输入框跟上后退后的 q");
    // 等防抖窗口过去：输入框的值等于 URL，不应该再写一次地址栏。
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 300));
    });
    expect(currentParams().get("q")).toBe("函数");
    expect(overviewCalls().map((call) => call.url.searchParams.get("q"))).toEqual(["函数", "三角"]);
  });

  it("换筛选后请求失败（422）：保留上次的结果与整个资源管理器，显示映射后的错误与「重试」「回到全部题目」", async () => {
    on("GET", "/api/bank/overview", (call) =>
      call.url.searchParams.get("type") === "single"
        ? problem(422, "validation_failed")
        : jsonResponse(overview({ items: [makeQuestion({ id: "q-1", stem: "第一题" })] })),
    );
    await renderPage();

    await pickOption("题型", "单选题", toolbar());
    await waitFor(() => query(".bank-notice.error") !== null, "检索失败提示");

    expect(query(".bank-explorer")).not.toBeNull();
    expect(query(".bank-folder-pane")).not.toBeNull();
    expect(query(".bank-toolbar")).not.toBeNull();
    expect(query('[data-question-card="q-1"]')).not.toBeNull();
    const notice = query(".bank-notice.error")!;
    expect(notice.textContent).toContain("操作失败（validation_failed）：服务端文案");
    expect(buttonByText(notice, "重试")).toBeDefined();
    expect(buttonByText(notice, "回到全部题目")).toBeDefined();

    // 「重试」照旧失败：还是同一个筛选，资源管理器还在。
    const before = overviewCalls().length;
    await click(buttonByText(notice, "重试"));
    await waitFor(() => overviewCalls().length > before, "重试的请求");
    await waitFor(() => query(".bank-notice.error") !== null, "重试后仍有错误提示");
    expect(query(".bank-explorer")).not.toBeNull();
  });

  it("「回到全部题目」回到不带参数的 /bank，列表重新加载、错误提示消失", async () => {
    on("GET", "/api/bank/overview", (call) => {
      if (call.url.searchParams.get("folderId") === "abc") return problem(422, "validation_failed");
      if (!call.url.searchParams.has("q")) {
        return jsonResponse(overview({ items: [makeQuestion({ id: "q-all", stem: "全部题目里的题" })] }));
      }
      return jsonResponse(overview());
    });
    await renderPage("/bank?q=函数");

    // 手改地址栏：folderId 不是 uuid 也不是 unfiled，后端 422。
    await act(async () => {
      void navigateTo?.("/bank?q=函数&folderId=abc");
    });
    await waitFor(() => query(".bank-notice.error") !== null, "检索失败提示");
    expect(query(".bank-explorer")).not.toBeNull();

    await click(buttonByText(query(".bank-notice.error")!, "回到全部题目"));
    await waitFor(() => query('[data-question-card="q-all"]') !== null, "全部题目加载出来");

    expect(currentSearch).toBe("");
    expect(searchInput()?.value).toBe("");
    expect(query(".bank-notice.error")).toBeNull();
    const last = overviewCalls().at(-1)!.url.searchParams;
    expect(last.has("q")).toBe(false);
    expect(last.has("folderId")).toBe(false);
  });

  it("换教学范围后新范围的请求失败：不拿旧范围的结果顶上（没有旧卡片/文件夹），显示整页错误态；切回去就恢复", async () => {
    on("GET", "/api/bank/overview", (call) =>
      call.url.searchParams.get("subject") === "语文"
        ? problem(500, "internal_error")
        : jsonResponse(
            overview({
              items: [makeQuestion({ id: "q-math", stem: "数学的题" })],
              folders: [makeFolder({ id: "f-math", name: "数学文件夹" })],
            }),
          ),
    );
    await mounted.render(<Harness entry="/bank?q=函数&page=2" withScope />);
    await waitFor(() => query('[data-question-card="q-math"]') !== null, "数学范围加载");
    expect(overviewCalls().at(-1)!.url.searchParams.get("subject")).toBe("数学");

    await act(async () => {
      setScopeSubject?.("语文");
    });
    await waitFor(() => query(".bank-notice.error") !== null, "语文范围失败");

    expect(overviewCalls().at(-1)!.url.searchParams.get("subject")).toBe("语文");
    expect(query(".bank-explorer")).toBeNull();
    expect(query('[data-question-card="q-math"]')).toBeNull();
    expect(query(".bank-folder-row")).toBeNull();
    const notice = query(".bank-notice.error")!;
    expect(notice.textContent).toContain("操作失败（internal_error）：服务端文案");
    expect(buttonByText(notice, "重试")).toBeDefined();
    expect(buttonByText(notice, "回到全部题目")).toBeDefined();

    // 切回数学：该范围自己的结果回来（缓存里的），错误条消失。
    await act(async () => {
      setScopeSubject?.("数学");
    });
    await waitFor(() => query('[data-question-card="q-math"]') !== null, "切回数学");
    expect(query(".bank-notice.error")).toBeNull();
  });

  it("首次加载就失败（没有任何上次结果）才显示整页错误态", async () => {
    on("GET", "/api/bank/overview", () => problem(422, "validation_failed"));
    await mounted.render(<Harness entry="/bank?folderId=abc" />);
    await waitFor(() => query(".bank-notice.error") !== null, "整页错误态");

    expect(query(".bank-explorer")).toBeNull();
    expect(buttonByText(query(".bank-notice.error")!, "回到全部题目")).toBeDefined();
  });

  it("被新筛选取代的上一次请求被 abort（signal.aborted）", async () => {
    await renderPage();
    on("GET", "/api/bank/overview", (call) =>
      call.url.searchParams.get("type") === "single" ? pendingUntilAbort(call) : jsonResponse(overview()),
    );

    await pickOption("题型", "单选题", toolbar());
    await waitFor(() => overviewCalls().length === 2, "第 2 次请求发出");
    const superseded = overviewCalls()[1]!;
    expect(superseded.signal?.aborted).toBe(false);

    await pickOption("题型", "填空题", toolbar());
    await waitFor(() => overviewCalls().length === 3, "第 3 次请求发出");

    expect(superseded.signal?.aborted).toBe(true);
    expect(overviewCalls()[2]!.signal?.aborted).toBe(false);
    expect(overviewCalls()[2]!.url.searchParams.get("type")).toBe("fill");
    expect(currentParams().get("type")).toBe("fill");
  });

  it("当前页比总览返回的 pageCount 大（比如批量操作后这一页空了）：page 被回退到最后一页，用 replace 不是 push（final-review-C M1，残留轮修正测试）", async () => {
    on("GET", "/api/bank/overview", (call) => {
      const requestedPage = Number(call.url.searchParams.get("page") ?? "1");
      return jsonResponse(overview({ items: [], pagination: { page: requestedPage, pageCount: 1, pageSize: 30, total: 0 } }));
    });
    // 两条历史记录（挂载前就存在的、和当前这条），这样「回退一步」在 replace 与 push 两种情况下
    // 落地的地方不一样，才能真正分辨钳page的这一下是不是 replace：
    // - replace（期望）：钳位改写的是当前这一条，历史长度不变，回退一步落到第 0 条（q=历史条目）；
    // - push（bug）：钳位另起一条，历史变成 3 条，回退一步落到的还是第 1 条（page=3，钳位之前那条）。
    // 上一版用单条历史，「回退」在两种情况下都无处可退，测不出区别（残留轮发现的问题）。
    await mounted.render(<Harness entry={["/bank?q=历史条目", "/bank?page=3"]} />);
    await waitFor(() => query(".bank-explorer") !== null, "题库页挂载");

    await waitFor(() => currentParams().has("page") === false, "page 被回退到 1（省略参数）");
    expect(overviewCalls().at(-1)!.url.searchParams.get("page")).toBe("1");

    await act(async () => {
      void navigateTo?.(-1);
    });
    // replace：历史长度没变，回退一步直接到挂载前就有的那条（q=历史条目），而不是钳位之前的 page=3。
    expect(currentParams().get("q")).toBe("历史条目");
    expect(currentParams().has("page")).toBe(false);
  });

  it("「清除 N 项」清掉 q/题型/标签/来源/答案/年级筛选（保留文件夹位置），输入框同步清空", async () => {
    on("GET", "/api/bank/overview", () => jsonResponse(overview({ folders: [makeFolder({ id: "f-1", name: "期中卷" })] })));
    await renderPage("/bank?q=函数&type=single&tag=期中&folderId=f-1&grade=七年级");

    await click(buttonByText(mounted.container, "清除 4 项"));

    expect(currentParams().toString()).toBe("folderId=f-1");
    expect(searchInput()?.value).toBe("");
  });

  it("年级筛选（09c §7.5）：选项来自 facets.grades，选中后与文件夹一起进请求；年级不进地址栏的位置", async () => {
    on("GET", "/api/bank/overview", () =>
      jsonResponse(
        overview({
          folders: [makeFolder({ id: "f-1", name: "期中卷" })],
          facets: { grades: [{ value: "七年级", count: 5 }, { value: null, count: 1 }], regions: [], textbooks: [] },
        }),
      ),
    );
    await renderPage("/bank?folderId=f-1");

    expect(await readOptions("年级", toolbar())).toEqual(["全部", "七年级", "未设置年级"]);
    await pickOption("年级", "七年级", toolbar());
    await waitFor(() => overviewCalls().length === 2, "选年级后的请求");

    expect(currentParams().get("grade")).toBe("七年级");
    expect(currentParams().get("folderId")).toBe("f-1");
    const params = overviewCalls()[1]!.url.searchParams;
    expect(params.get("grade")).toBe("七年级");
    expect(params.get("folderId")).toBe("f-1");
    expect(query('nav[aria-label="当前位置"]')!.textContent).not.toContain("七年级");
    expect(buttonByText(mounted.container, "清除 1 项")).toBeDefined();

    await pickOption("年级", "未设置年级", toolbar());
    await waitFor(() => currentParams().get("grade") === "__unset__", "未设置年级进 URL");
  });

  it("筛选没有结果：空状态「没有符合条件的题目」+「清除筛选」；（在自建文件夹里）没筛选时是「这个文件夹还是空的」", async () => {
    // 11 阶段起没选文件夹时空状态说「没有符合条件的题目」（见下方「空状态文案」），所以这里放在自建文件夹里。
    on("GET", "/api/bank/overview", () =>
      jsonResponse(
        overview({
          items: [],
          pagination: { page: 1, pageCount: 0, pageSize: 30, total: 0 },
          folders: [makeFolder({ id: "f-1", name: "期中卷" })],
        }),
      ),
    );
    await renderPage("/bank?folderId=f-1&type=single");
    await waitFor(() => query(".ui-empty") !== null, "空状态");
    expect(query(".ui-empty")!.textContent).toContain("没有符合条件的题目");

    await click(buttonByText(query(".ui-empty")!, "清除筛选"));
    await waitFor(() => !currentParams().has("type"), "清除筛选");
    await waitFor(() => query(".ui-empty")?.textContent?.includes("这个文件夹还是空的") === true, "空文件夹");
    expect(currentParams().get("folderId")).toBe("f-1");
    expect(query(".ui-empty")!.textContent).not.toContain("清除筛选");
  });
});

describe("BankPage——空状态文案", () => {
  const empty = { items: [], pagination: { page: 1, pageCount: 0, pageSize: 30, total: 0 } };

  function emptyStateText(): string {
    return query(".bank-explorer .ui-empty")?.textContent ?? "";
  }

  it("有检索条件、没有结果：「没有符合条件的题目」（不说「文件夹」）", async () => {
    on("GET", "/api/bank/overview", () => jsonResponse(overview(empty)));
    await renderPage("/bank?q=函数");
    await waitFor(() => emptyStateText() !== "", "空状态出现");
    expect(emptyStateText()).toContain("没有符合条件的题目");
    expect(emptyStateText()).not.toContain("文件夹");
  });

  it("没选文件夹、也没有检索条件：同样是「没有符合条件的题目」", async () => {
    on("GET", "/api/bank/overview", () => jsonResponse(overview(empty)));
    await renderPage("/bank");
    await waitFor(() => emptyStateText() !== "", "空状态出现");
    expect(emptyStateText()).toContain("没有符合条件的题目");
  });

  it("在自建文件夹里、没有检索条件：「这个文件夹还是空的」", async () => {
    on("GET", "/api/bank/overview", () =>
      jsonResponse(overview({ ...empty, folders: [makeFolder({ id: "f-1", name: "期中卷" })] })),
    );
    await renderPage("/bank?folderId=f-1");
    await waitFor(() => emptyStateText() !== "", "空状态出现");
    expect(emptyStateText()).toContain("这个文件夹还是空的");
  });
});

// ---------------------------------------------------------------------------
// 文件夹：失效后以服务端为准
// ---------------------------------------------------------------------------

describe("BankPage——文件夹写操作都以重新请求的总览为准", () => {
  it("新建文件夹 → 失效 → 重新请求：文件夹与计数只来自新的总览（中间没有本地插入），并进入新文件夹", async () => {
    await renderPage("/bank");
    expect(query(".bank-folder-row")).toBeNull();

    const gate = deferred();
    on("POST", "/api/question-folders", () =>
      jsonResponse({ id: "f-new", name: "新文件夹", parentId: null, questionCount: 0 }, 201),
    );
    on("GET", "/api/bank/overview", async () => {
      await gate.promise;
      return jsonResponse(
        overview({ folders: [makeFolder({ id: "f-new", name: "新文件夹", questionCount: 2 })] }),
      );
    });
    const before = overviewCalls().length;

    await click(query('.folder-pane-heading button[title="新建文件夹"]'));
    await submitPrompt("新建文件夹名称", "新文件夹");
    await waitFor(() => callsTo("POST", "/api/question-folders").length === 1, "POST /question-folders");
    await waitFor(() => overviewCalls().length > before, "失效后重新请求总览");

    expect(callsTo("POST", "/api/question-folders")[0]!.body).toEqual({ name: "新文件夹", parentId: null });
    expect(toastText()).toContain("已创建“新文件夹”");
    expect(query(".bank-notice")).toBeNull();
    expect(currentParams().get("folderId")).toBe("f-new");
    // 重新请求还没回来：树上没有凭 POST 回执插进去的行。
    expect(query(".bank-folder-row")).toBeNull();

    await act(async () => {
      gate.resolve();
    });
    await waitFor(() => query(".bank-folder-row") !== null, "新文件夹出现在树上");

    const row = query(".bank-folder-row")!;
    expect(row.textContent).toContain("新文件夹");
    expect(row.querySelector("small")?.textContent).toBe("2");
    expect(row.className).toContain("active");
  });

  it("文件夹操作失败（如 folder_not_empty）用页面级 .bank-notice.error 显示映射后的文案", async () => {
    on("GET", "/api/bank/overview", () => jsonResponse(overview({ folders: [makeFolder({ id: "f-1", name: "期中卷" })] })));
    await renderPage("/bank");
    on("DELETE", "/api/question-folders/f-1", () => problem(409, "folder_not_empty"));

    await click(query('.bank-folder-row button[title="删除空文件夹"]'));
    await confirmIn("删除空文件夹“期中卷”？");
    await waitFor(() => query(".bank-notice.error") !== null, "错误提示");

    expect(query(".bank-notice.error")?.textContent).toBe(
      "请先移走文件夹中的题目和子文件夹，再删除此文件夹（其中可能有其他学科/学段或尚未入库的题目）",
    );
  });
});

// ---------------------------------------------------------------------------
// 选择与批量操作
// ---------------------------------------------------------------------------

describe("BankPage——选择篮与批量操作", () => {
  it("批量删除成功：重新请求回来之前头部统计不变（没有本地减法），回来后是服务端的新数字；选择清空", async () => {
    await renderPage("/bank");
    await click(query('[data-question-card="q-1"] .question-check'));
    expect(query(".question-basket-trigger")?.textContent).toContain("已选 1 道");

    const gate = deferred();
    on("POST", "/api/questions/batch-delete", () => jsonResponse({ deleted: 2, fileCleanupFailures: 0 }));
    on("GET", "/api/bank/overview", async () => {
      await gate.promise;
      return jsonResponse(overview({ items: [], stats: { approved: 10, papers: 3, total: 10, withAssets: 3 } }));
    });

    await click(query(".bank-delete-selected"));
    await confirmIn(DELETE_CONFIRM_TITLE);
    await waitFor(() => callsTo("POST", "/api/questions/batch-delete").length === 1, "POST batch-delete");
    await waitFor(() => toastText().includes("已永久删除 2 道题"), "成功提示");

    // 只在浮动操作条里确认一次，页面不再重复确认
    expect(queryDialog(DELETE_CONFIRM_TITLE)).toBeNull();
    expect(document.querySelectorAll('[role="alertdialog"],[role="dialog"]')).toHaveLength(0);
    expect(callsTo("POST", "/api/questions/batch-delete")[0]!.body).toEqual({ ids: ["q-1"] });
    await flushMotion();
    expect(query(".question-basket-trigger")).toBeNull();
    expect(query(".bank-summary")?.textContent).toBe("12 道已入库4 道含图3 份试卷");

    await act(async () => {
      gate.resolve();
    });
    await waitFor(() => query(".bank-summary")?.textContent === "10 道已入库3 道含图3 份试卷", "服务端的新统计");
  });

  it("批量删除被拒（question_referenced）：命令条显示映射后的文案，选择保留，不重新请求", async () => {
    await renderPage("/bank");
    await click(query('[data-question-card="q-1"] .question-check'));
    on("POST", "/api/questions/batch-delete", () => problem(409, "question_referenced"));
    const before = overviewCalls().length;

    await click(query(".bank-delete-selected"));
    await confirmIn(DELETE_CONFIRM_TITLE);
    await waitFor(() => query("[data-bulk-actions-error]") !== null, "命令条错误");

    expect(query("[data-bulk-actions-error]")?.textContent).toBe("有题目已被组卷或作业引用，不能删除");
    expect(query(".question-basket-trigger")?.textContent).toContain("已选 1 道");
    expect(overviewCalls()).toHaveLength(before);
  });

  it("批量删除被拒后点「取消选择」：错误条随之消失，再选题也不会冒出上一批的错误", async () => {
    await renderPage("/bank");
    await click(query('[data-question-card="q-1"] .question-check'));
    on("POST", "/api/questions/batch-delete", () => problem(409, "question_referenced"));

    await click(query(".bank-delete-selected"));
    await confirmIn(DELETE_CONFIRM_TITLE);
    await waitFor(() => query("[data-bulk-actions-error]") !== null, "命令条错误");

    await click(query('.ui-floatbar button[aria-label="取消选择"]'));
    await flushMotion();
    expect(query("[data-bulk-actions-error]")).toBeNull();

    await click(query('[data-question-card="q-1"] .question-check'));
    expect(query("[data-bulk-actions-error]")).toBeNull();
  });

  it("批量移动：请求体带有序 ids 与目标文件夹，成功后失效重新请求、提示服务端回执里的题数", async () => {
    on("GET", "/api/bank/overview", () =>
      jsonResponse(
        overview({
          items: [makeQuestion({ id: "q-1", stem: "第一题" }), makeQuestion({ id: "q-2", stem: "第二题" })],
          folders: [makeFolder({ id: "f-1", name: "期中卷" })],
        }),
      ),
    );
    await renderPage("/bank");
    await click(query('[data-question-card="q-2"] .question-check'));
    await click(query('[data-question-card="q-1"] .question-check'));
    on("POST", "/api/questions/batch-move", () => jsonResponse({ moved: 3, folderId: "f-1" }));
    const before = overviewCalls().length;

    await pickOption("移动 2 题到", "期中卷");
    await waitFor(() => overviewCalls().length > before, "移动后重新请求");

    expect(callsTo("POST", "/api/questions/batch-move")[0]!.body).toEqual({ ids: ["q-2", "q-1"], folderId: "f-1" });
    await waitFor(() => toastText().includes("已移动 3 道题"), "成功提示");
    await flushMotion();
    expect(query(".question-basket-trigger")).toBeNull();
  });

  it("「选中整组」：不在本页的成员经 /questions/approved?ids=… 取回，按材料顺序进选题篮", async () => {
    const material = { id: "m-1", content: "阅读下面的材料", assets: [], memberQuestionIds: ["q-a", "q-b", "q-c"] };
    on("GET", "/api/bank/overview", () =>
      jsonResponse(overview({ items: [makeQuestion({ id: "q-a", stem: "材料第一问", material })] })),
    );
    on("GET", "/api/questions/approved", () =>
      jsonResponse([makeQuestion({ id: "q-b", stem: "材料第二问" }), makeQuestion({ id: "q-c", stem: "材料第三问" })]),
    );
    await renderPage("/bank");

    await click(query("[data-select-group]"));
    await waitFor(() => query(".question-basket-trigger")?.textContent?.includes("已选 3 道") === true, "整组进篮");

    const approved = callsTo("GET", "/api/questions/approved");
    expect(approved).toHaveLength(1);
    expect(approved[0]!.url.searchParams.getAll("ids")).toEqual(["q-b", "q-c"]);

    await click(query(".question-basket-trigger"));
    const stems = [...document.querySelectorAll(".question-basket ol li p")].map((p) => p.textContent);
    expect(stems).toEqual(["材料第一问", "材料第二问", "材料第三问"]);
  });

  it("选择跨页保留：选了第 1 页的题再翻页，选题篮里还在", async () => {
    on("GET", "/api/bank/overview", (call) =>
      call.url.searchParams.get("page") === "2"
        ? jsonResponse(
            overview({
              items: [makeQuestion({ id: "q-2", stem: "第二页的题" })],
              pagination: { page: 2, pageCount: 2, pageSize: 30, total: 31 },
            }),
          )
        : jsonResponse(overview({ pagination: { page: 1, pageCount: 2, pageSize: 30, total: 31 } })),
    );
    await renderPage("/bank");
    await click(query('[data-question-card="q-1"] .question-check'));

    await click(buttonByText(query(".bank-pagination")!, "下一页"));
    await waitFor(() => query('[data-question-card="q-2"]') !== null, "第 2 页");

    expect(currentParams().get("page")).toBe("2");
    expect(query(".question-basket-trigger")?.textContent).toContain("已选 1 道");
  });

  it("选择清空后抽屉收起：开着抽屉点「取消选择」，再选一道题只出现触发器、不自己弹开抽屉", async () => {
    await renderPage("/bank");
    await click(query('[data-question-card="q-1"] .question-check'));
    await click(query(".question-basket-trigger"));
    expect(query(".question-basket")).not.toBeNull();

    await click(buttonByText(query(".question-basket")!, "取消选择"));
    await flushMotion();
    expect(query(".question-basket")).toBeNull();
    expect(query(".question-basket-trigger")).toBeNull();

    await click(query('[data-question-card="q-1"] .question-check'));
    await flushMotion();

    expect(query(".question-basket-trigger")?.textContent).toContain("已选 1 道");
    expect(query(".question-basket-trigger")?.getAttribute("aria-expanded")).toBe("false");
    expect(query(".question-basket")).toBeNull();
    expect(query(".ui-sheet-scrim")).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// 变式对话框（Task 16）
// ---------------------------------------------------------------------------

function variationRun(over: Record<string, unknown> = {}): Record<string, unknown> {
  const candidate = (ordinal: number) => ({
    id: `cand-${ordinal}`,
    ordinal,
    status: "awaiting_teacher",
    diagramPreviewUrl: null,
    question: { type: "single", stem: `候选 ${ordinal} 题干`, options: [], answer: "A", analysis: "解析", tags: [], changeNote: "改了数值", diagram: null },
    review: { mode: "multi_agent", status: "passed", score: 90, issues: [], reviewer: "审校模型" },
  });
  return {
    runId: "run-1",
    status: "awaiting_teacher",
    cached: false,
    qualityMode: "reviewed",
    diagramMode: "auto",
    difficulty: "similar",
    requestedCount: 2,
    sourceQuestionId: "q-1",
    error: null,
    errorCode: null,
    createdAt: "2026-09-27T08:00:00Z",
    updatedAt: "2026-09-27T08:01:00Z",
    completedAt: null,
    workflow: {
      generator: "命题模型",
      generatorProfileId: null,
      reviewer: "审校模型",
      reviewerProfileId: null,
      rejectedCandidateCount: 0,
      rejectedReasons: [],
      passed: 2,
      revised: 0,
      rulesPassed: 2,
      diagrams: 0,
      stageHistory: [],
      acceptedCandidateIds: [],
    },
    candidates: [candidate(1), candidate(2)],
    ...over,
  };
}

function twoCards(): BankOverview {
  return overview({
    items: [makeQuestion({ id: "q-1", stem: "第一题" }), makeQuestion({ id: "q-2", stem: "第二题" })],
  });
}

/** 对话框自己要的两个 GET：命题 / 审校模型下拉的配置列表，与生成期间按幂等键的轮询（运行还没建好 → 404）。 */
function stubVariationEndpoints(): void {
  on("GET", "/api/models", () => jsonResponse({ items: [], defaultProfileId: null }));
  on("GET", "/api/variation-runs/by-key/*", () => problem(404, "not_found"));
}

function variationDialog(): HTMLElement | null {
  return query(".variation-dialog");
}

async function openVariationFor(questionId: string): Promise<void> {
  await click(buttonByText(query(`[data-question-card="${questionId}"]`)!, "生成变式"));
  await waitFor(() => variationDialog() !== null, "变式对话框打开");
}

describe("BankPage——变式对话框", () => {
  it("「生成变式」为那张卡片打开对话框；关闭后清掉来源，再点另一张打开的是另一张的", async () => {
    on("GET", "/api/bank/overview", () => jsonResponse(twoCards()));
    stubVariationEndpoints();
    await renderPage("/bank");
    expect(variationDialog()).toBeNull();

    await openVariationFor("q-2");
    expect(query(".variation-source")?.textContent).toContain("第二题");
    expect(query("[data-variation-source]")).toBeNull();

    await click(buttonByText(query(".variation-dialog > footer")!, "取消"));
    expect(variationDialog()).toBeNull();

    await openVariationFor("q-1");
    expect(query(".variation-source")?.textContent).toContain("第一题");
    expect(query(".variation-source")?.textContent).not.toContain("第二题");
  });

  it("对话框已发出请求（active）时，另一张卡片的「生成变式」被忽略，不替换当前对话框（final-review-D M2）", async () => {
    on("GET", "/api/bank/overview", () => jsonResponse(twoCards()));
    stubVariationEndpoints();
    on("POST", "/api/questions/q-1/variations", () => new Promise<Response>(() => {}));
    await renderPage("/bank");

    await openVariationFor("q-1");
    await click(buttonByText(query(".variation-dialog > footer")!, "开始生成"));
    await waitFor(() => query(".variation-workflow-loading") !== null, "进入生成中");
    const dialogNode = variationDialog();

    await click(buttonByText(query('[data-question-card="q-2"]')!, "生成变式"));

    expect(variationDialog()).toBe(dialogNode);
    expect(query(".variation-workflow-loading")).not.toBeNull();
    expect(callsTo("POST", "/api/questions/q-2/variations")).toHaveLength(0);
  });

  it("采用成功：页面提示「已采用 N 道…审校记录已随题保存」，关闭对话框并重新请求总览", async () => {
    stubVariationEndpoints();
    on("POST", "/api/questions/q-1/variations", () => jsonResponse(variationRun(), 201));
    on("POST", "/api/variation-runs/run-1/accept", () => jsonResponse({ runId: "run-1", accepted: 2, questions: [] }));
    await renderPage("/bank");

    await openVariationFor("q-1");
    await click(buttonByText(query(".variation-dialog > footer")!, "开始生成"));
    await waitFor(() => query(".variation-candidate-list") !== null, "进入候选审阅");
    const postBody = callsTo("POST", "/api/questions/q-1/variations")[0]!.body as Record<string, unknown>;
    expect(postBody.idempotencyKey).toMatch(/^[A-Za-z0-9_-]{16,100}$/);

    const before = overviewCalls().length;
    await click(buttonByText(query(".variation-dialog > footer")!, "采用已选 (2)"));
    await waitFor(() => variationDialog() === null, "采用后关闭对话框");
    await waitFor(() => overviewCalls().length > before, "采用后重新请求总览");

    expect(callsTo("POST", "/api/variation-runs/run-1/accept")[0]!.body).toEqual({ candidateIds: ["cand-1", "cand-2"] });
    await waitFor(() => toastText().includes("已采用 2 道变式题并加入原题文件夹，审校记录已随题保存"), "采用提示");
  });

  it("有候选时关闭 = 放弃本批：打 discard，成功后关闭并提示「本批候选题已放弃…」", async () => {
    stubVariationEndpoints();
    on("POST", "/api/questions/q-1/variations", () => jsonResponse(variationRun(), 201));
    on("POST", "/api/variation-runs/run-1/discard", () => jsonResponse(variationRun({ status: "cancelled" })));
    await renderPage("/bank");

    await openVariationFor("q-1");
    await click(buttonByText(query(".variation-dialog > footer")!, "开始生成"));
    await waitFor(() => query(".variation-candidate-list") !== null, "进入候选审阅");

    await click(query('.variation-dialog header button[aria-label="关闭"]'));
    await waitFor(() => variationDialog() === null, "放弃后关闭对话框");

    expect(callsTo("POST", "/api/variation-runs/run-1/discard")).toHaveLength(1);
    await waitFor(() => toastText().includes("本批候选题已放弃，正式题库没有发生变化"), "放弃提示");
  });

  it("还没发出请求时来源题从数据里消失 → 对话框随之卸载、来源清空；它再回来也不会自己弹回", async () => {
    let items = twoCards().items;
    on("GET", "/api/bank/overview", () => jsonResponse(overview({ items })));
    stubVariationEndpoints();
    await renderPage("/bank");
    await openVariationFor("q-1");

    items = items.filter((item) => item.id !== "q-1");
    await act(async () => {
      await client.invalidateQueries({ queryKey: ["bank"] });
    });
    await waitFor(() => query('[data-question-card="q-1"]') === null, "重新请求后 q-1 不见了");
    expect(variationDialog()).toBeNull();

    items = twoCards().items;
    await act(async () => {
      await client.invalidateQueries({ queryKey: ["bank"] });
    });
    await waitFor(() => query('[data-question-card="q-1"]') !== null, "q-1 回来了");
    expect(variationDialog()).toBeNull();
  });
});

describe("BankPage——变式对话框在重新拉取时不被卸载", () => {
  function byKeyCalls(): FetchCall[] {
    return calls.filter((call) => call.method === "GET" && call.url.pathname.startsWith("/api/variation-runs/by-key/"));
  }

  async function dropCard(questionId: string, setItems: (next: BankOverview["items"]) => void, items: BankOverview["items"]) {
    setItems(items.filter((item) => item.id !== questionId));
    await act(async () => {
      await client.invalidateQueries({ queryKey: ["bank"] });
    });
    await waitFor(() => query(`[data-question-card="${questionId}"]`) === null, `重新请求后 ${questionId} 不见了`);
  }

  it("生成中：重新拉取的这一页里没有这张卡片了 → 对话框还在（同一个节点）、同一个键继续轮询", async () => {
    let items = twoCards().items;
    on("GET", "/api/bank/overview", () => jsonResponse(overview({ items })));
    stubVariationEndpoints();
    on("POST", "/api/questions/q-1/variations", () => new Promise<Response>(() => {}));
    await renderPage("/bank");
    await openVariationFor("q-1");
    await click(buttonByText(query(".variation-dialog > footer")!, "开始生成"));
    await waitFor(() => query(".variation-workflow-loading") !== null, "进入生成中");
    const dialogNode = variationDialog();
    const key = (callsTo("POST", "/api/questions/q-1/variations")[0]!.body as Record<string, unknown>).idempotencyKey as string;

    await dropCard("q-1", (next) => (items = next), items);

    expect(variationDialog()).toBe(dialogNode);
    expect(query(".variation-workflow-loading")).not.toBeNull();
    expect(callsTo("POST", "/api/questions/q-1/variations")).toHaveLength(1);
    expect(byKeyCalls().length).toBeGreaterThan(0);
    expect(byKeyCalls().every((call) => call.url.pathname === `/api/variation-runs/by-key/${key}`)).toBe(true);
  });

  it("审阅中：卡片从这一页消失 → 对话框与候选都还在，照样能采用", async () => {
    let items = twoCards().items;
    on("GET", "/api/bank/overview", () => jsonResponse(overview({ items })));
    stubVariationEndpoints();
    on("POST", "/api/questions/q-1/variations", () => jsonResponse(variationRun(), 201));
    on("POST", "/api/variation-runs/run-1/accept", () => jsonResponse({ runId: "run-1", accepted: 2, questions: [] }));
    await renderPage("/bank");
    await openVariationFor("q-1");
    await click(buttonByText(query(".variation-dialog > footer")!, "开始生成"));
    await waitFor(() => query(".variation-candidate-list") !== null, "进入候选审阅");
    const dialogNode = variationDialog();

    await dropCard("q-1", (next) => (items = next), items);

    expect(variationDialog()).toBe(dialogNode);
    expect(query(".variation-candidate-list")).not.toBeNull();
    await click(buttonByText(query(".variation-dialog > footer")!, "采用已选 (2)"));
    await waitFor(() => variationDialog() === null, "采用后关闭对话框");
    expect(callsTo("POST", "/api/variation-runs/run-1/accept")).toHaveLength(1);
    await waitFor(() => toastText().includes("已采用 2 道变式题"), "采用提示");
  });

  it("删除了这道题（批量删除成功、ids 里有它）→ 生成中也清掉来源、卸载对话框", async () => {
    let items = twoCards().items;
    on("GET", "/api/bank/overview", () => jsonResponse(overview({ items })));
    stubVariationEndpoints();
    on("POST", "/api/questions/q-1/variations", () => new Promise<Response>(() => {}));
    on("POST", "/api/questions/batch-delete", () => {
      items = items.filter((item) => item.id !== "q-1");
      return jsonResponse({ deleted: 1, fileCleanupFailures: 0 });
    });
    await renderPage("/bank");
    await click(query('[data-question-card="q-1"] .question-check'));
    await openVariationFor("q-1");
    await click(buttonByText(query(".variation-dialog > footer")!, "开始生成"));
    await waitFor(() => query(".variation-workflow-loading") !== null, "进入生成中");

    await click(query(".bank-delete-selected"));
    await confirmIn(DELETE_CONFIRM_TITLE);
    await waitFor(() => callsTo("POST", "/api/questions/batch-delete").length === 1, "POST batch-delete");
    await waitFor(() => variationDialog() === null, "删除后卸载对话框");
    expect(callsTo("POST", "/api/questions/batch-delete")[0]!.body).toEqual({ ids: ["q-1"] });
  });

  it("切换教学范围后新范围的总览请求失败（500）：运行中的对话框仍然挂载、继续轮询同一个键（final-review-D M1）", async () => {
    on("GET", "/api/bank/overview", (call) =>
      call.url.searchParams.get("subject") === "语文" ? problem(500, "internal_error") : jsonResponse(twoCards()),
    );
    stubVariationEndpoints();
    on("POST", "/api/questions/q-1/variations", () => new Promise<Response>(() => {}));
    await mounted.render(<Harness entry="/bank" withScope />);
    await waitFor(() => query('[data-question-card="q-1"]') !== null, "数学范围加载");

    await openVariationFor("q-1");
    await click(buttonByText(query(".variation-dialog > footer")!, "开始生成"));
    await waitFor(() => query(".variation-workflow-loading") !== null, "进入生成中");
    const dialogNode = variationDialog();
    const key = (callsTo("POST", "/api/questions/q-1/variations")[0]!.body as Record<string, unknown>)
      .idempotencyKey as string;

    await act(async () => {
      setScopeSubject?.("语文");
    });
    await waitFor(() => query(".bank-notice.error") !== null, "语文范围的总览请求失败");

    // 换范围之前那个 `if (!data)` 分支不再卸载对话框：同一个节点，还在生成中，POST 只发过一次。
    expect(variationDialog()).toBe(dialogNode);
    expect(query(".variation-workflow-loading")).not.toBeNull();
    expect(callsTo("POST", "/api/questions/q-1/variations")).toHaveLength(1);
    expect(byKeyCalls().length).toBeGreaterThan(0);
    expect(byKeyCalls().every((call) => call.url.pathname === `/api/variation-runs/by-key/${key}`)).toBe(true);
  });

  it("删除的不是这道题 → 生成中的对话框不受影响", async () => {
    let items = twoCards().items;
    on("GET", "/api/bank/overview", () => jsonResponse(overview({ items })));
    stubVariationEndpoints();
    on("POST", "/api/questions/q-1/variations", () => new Promise<Response>(() => {}));
    on("POST", "/api/questions/batch-delete", () => {
      items = items.filter((item) => item.id !== "q-2");
      return jsonResponse({ deleted: 1, fileCleanupFailures: 0 });
    });
    await renderPage("/bank");
    await click(query('[data-question-card="q-2"] .question-check'));
    await openVariationFor("q-1");
    await click(buttonByText(query(".variation-dialog > footer")!, "开始生成"));
    await waitFor(() => query(".variation-workflow-loading") !== null, "进入生成中");
    const dialogNode = variationDialog();

    await click(query(".bank-delete-selected"));
    await confirmIn(DELETE_CONFIRM_TITLE);
    await waitFor(() => query('[data-question-card="q-2"]') === null, "q-2 删掉了");
    expect(variationDialog()).toBe(dialogNode);
  });
});

// ---------------------------------------------------------------------------
// 合并卡片与教学画像
// ---------------------------------------------------------------------------

describe("BankPage——合并卡片与教学画像", () => {
  it("合并卡片「拆开」：确认后打 opt-out 端点，成功后重新请求总览", async () => {
    on("GET", "/api/bank/overview", () =>
      jsonResponse(
        overview({
          items: [
            makeQuestion({
              id: "q-a",
              merge: { answersDisagree: false, groupId: "g-1", isMain: true, mainQuestionId: "q-a", pinned: false },
              sources: [source("q-a", "期中卷"), source("q-b", "期末卷")],
            }),
          ],
        }),
      ),
    );
    await renderPage("/bank");
    on("POST", "/api/questions/q-a/merge/opt-out", () => jsonResponse({}));
    const before = overviewCalls().length;

    await click(query('[data-source-optout="q-a"]'));
    await confirmIn(OPT_OUT_CONFIRM_TITLE);
    await waitFor(() => overviewCalls().length > before, "拆开后重新请求");

    expect(callsTo("POST", "/api/questions/q-a/merge/opt-out")).toHaveLength(1);
  });

  it("教学画像：保存发 PUT /bank/profile，成功后关弹窗、给提示并重新请求总览", async () => {
    await renderPage("/bank");
    on("PUT", "/api/bank/profile", (call) => jsonResponse(call.body));
    const before = overviewCalls().length;

    await click(query(".teacher-profile-summary"));
    expect(queryDialog("我的教学画像")).not.toBeNull();
    await click(query(".profile-save"));
    await waitFor(() => queryDialog("我的教学画像") === null, "弹窗关闭");
    await waitFor(() => overviewCalls().length > before, "保存后重新请求");

    expect(callsTo("PUT", "/api/bank/profile")[0]!.body).toEqual({ region: "全国", textbook: "人教版", grades: [] });
    expect(toastText()).toContain("教学画像已保存，后续识题会自动使用对应地区与教材标签");
  });
});

// ---------------------------------------------------------------------------
// 页头（09c §7.2）：标题、概况、列表 / 平铺切换（原 BulkActions 的两条视图用例搬到这里）
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// 就地编辑面板 + 原卷对照（09c §7.9~§7.10；原「编辑的兜底」一条改为面板里的「在审核台打开」）
// ---------------------------------------------------------------------------

describe("BankPage——就地编辑面板与原卷对照", () => {
  function questionDetail(id: string, documentId = "doc-1") {
    return {
      id, documentId, sectionId: "sec-1", number: "1", type: "single", stem: "第一题", options: [{ key: "A", content: "甲" }],
      answer: "A", analysis: "", answerStatus: "present", pageNumber: 1, bbox: null, status: "approved", needsHumanReview: false,
      confidence: 0.9, score: 5, visibility: "private", folderId: null, sources: [], tags: [], merge: null, mergeOptOut: false,
    };
  }

  function reviewData(documentId: string) {
    return {
      document: { id: documentId },
      pages: [{ id: `${documentId}-p1`, pageNumber: 1, width: 800, height: 1100, status: "ready", imageUrl: `/img/${documentId}/1.jpg` }],
      sections: [{ id: "s1", questions: [] }],
      reviewReady: true, integrityFailure: null, sectionWarnings: [], stats: {},
    };
  }

  function editSheet(): HTMLElement | null {
    return query(".question-edit-sheet");
  }

  function compareSheet(): HTMLElement | null {
    return query(".source-compare-sheet");
  }

  beforeEach(() => {
    on("GET", "/api/questions/*", (call) => jsonResponse(questionDetail(decodeURIComponent(call.url.pathname.split("/").pop()!))));
    on("GET", "/api/documents/*", (call) => jsonResponse(reviewData(call.url.pathname.split("/")[3]!)));
  });

  it("点卡片的「编辑」→ URL 带 edit=、页码不变，编辑面板打开；原卷对照按本机记忆决定开不开", async () => {
    window.localStorage.setItem("jianti.bank.compareOpen", "1");
    on("GET", "/api/bank/overview", () => jsonResponse(overview({ pagination: { page: 2, pageCount: 3, pageSize: 30, total: 90 } })));
    await renderPage("/bank?page=2");
    await click(query('[data-question-card="q-1"] .edit-action'));
    await waitFor(() => editSheet()?.querySelector("textarea") !== null, "编辑面板到数");
    expect(currentParams().get("edit")).toBe("q-1");
    expect(currentParams().get("page")).toBe("2");
    expect(callsTo("GET", "/api/questions/q-1")).toHaveLength(1);
    expect(compareSheet()).not.toBeNull();
    expect(editSheet()!.querySelector('button[aria-pressed="true"]')!.textContent).toContain("原卷对照");

    // 在面板里收起对照 → 本机记住「关」，下次点「编辑」不再打开
    await click(compareSheet()!.querySelector('[aria-label="收起原卷对照"]'));
    await flushMotion();
    expect(window.localStorage.getItem("jianti.bank.compareOpen")).toBe("0");
    expect(compareSheet()).toBeNull();
  });

  it("点来源链接 → 两个面板都打开，对照的是被点的那一份来源", async () => {
    on("GET", "/api/bank/overview", () =>
      jsonResponse(overview({ items: [makeQuestion({ id: "q-1", stem: "第一题", sources: [source("q-1", "2021答案.pdf"), source("q-2", "2021答案-副本.pdf")] })] })),
    );
    await renderPage("/bank");
    await click(query('[data-question-card="q-1"] .src-toggle')); // 展开「另见」
    await click(query('[data-question-card="q-1"] button[data-question-source-link="q-2"]'));
    await waitFor(() => Boolean(compareSheet()?.querySelector(".scan-page img")), "对照页图");
    expect(currentParams().get("edit")).toBe("q-1");
    expect(editSheet()).not.toBeNull();
    expect(callsTo("GET", "/api/documents/doc-q-2/review")).toHaveLength(1);
    expect(callsTo("GET", "/api/documents/doc-q-1/review")).toHaveLength(0);
    const pressed = [...compareSheet()!.querySelectorAll('.src-tabs .chip[aria-pressed="true"]')].map((chip) => chip.textContent);
    expect(pressed).toEqual(["2021答案-副本 · 一、选择题 · 第 1 题"]);
  });

  it("带 ?edit=q-1 挂载 → 面板打开（刷新恢复）；关闭 → URL 去掉 edit", async () => {
    await renderPage("/bank?edit=q-1");
    await waitFor(() => editSheet()?.querySelector("textarea") !== null, "编辑面板到数");
    expect(compareSheet()).toBeNull(); // 本机没有记住开着对照
    await click(editSheet()!.querySelector('.qd-head [aria-label="关闭"]'));
    await waitFor(() => !currentParams().has("edit"), "URL 去掉 edit");
    await flushMotion();
    expect(editSheet()).toBeNull();
  });

  it("面板里有改动时点目录里的另一个文件夹 → 先问「放弃未保存的修改？」，取消则不跳；确认后跳过去并关掉面板", async () => {
    on("GET", "/api/bank/overview", () => jsonResponse(overview({ folders: [makeFolder({ id: "f-1", name: "期中", questionCount: 1 })] })));
    await renderPage("/bank?edit=q-1");
    await waitFor(() => editSheet()?.querySelector("textarea") !== null, "编辑面板到数");
    await typeValue(editSheet()!.querySelector("textarea"), "改过的题干");

    await click(query(".bank-folder-row .dir-item"));
    await flushMotion();
    expect(queryDialog("放弃未保存的修改？")).not.toBeNull();
    await cancelIn("放弃未保存的修改？");
    expect(currentParams().get("folderId")).toBeNull();
    expect(currentParams().get("edit")).toBe("q-1");
    expect(editSheet()!.querySelector("textarea")!.value).toBe("改过的题干");

    await click(query(".bank-folder-row .dir-item"));
    await flushMotion();
    await confirmIn("放弃未保存的修改？");
    await waitFor(() => currentParams().get("folderId") === "f-1", "跳到文件夹");
    expect(currentParams().has("edit")).toBe(false);
  });

  it("原卷题的面板里「在审核台打开」站内跳到审核台并定位到这道题；原卷已移除的题没有这个入口", async () => {
    on("GET", "/api/bank/overview", () =>
      jsonResponse(
        overview({
          items: [
            makeQuestion({ id: "q-1", stem: "第一题" }),
            makeQuestion({ id: "q-gone", stem: "原卷已移除", document: { ...makeQuestion().document, sourceRemoved: true } }),
          ],
        }),
      ),
    );
    let pathname = "";
    let search = "";
    function PathProbe(): null {
      const location = useLocation();
      pathname = location.pathname;
      search = location.search;
      return null;
    }
    await mounted.render(
      <QueryClientProvider client={client}>
        <MemoryRouter initialEntries={["/bank"]}>
          <Routes>
            <Route path="/bank" element={<><BankPage /><PathProbe /></>} />
            <Route path="*" element={<PathProbe />} />
          </Routes>
        </MemoryRouter>
      </QueryClientProvider>,
    );
    await waitFor(() => query('[data-question-card="q-gone"]') !== null, "题库页挂载");

    await click(query('[data-question-card="q-gone"] .edit-action'));
    await waitFor(() => editSheet()?.querySelector("textarea") !== null, "原卷已移除的题也能编辑");
    expect([...editSheet()!.querySelectorAll("a")].some((link) => link.textContent?.includes("在审核台打开"))).toBe(false);
    await click(editSheet()!.querySelector('.qd-head [aria-label="关闭"]'));
    await flushMotion();

    await click(query('[data-question-card="q-1"] .edit-action'));
    await waitFor(() => editSheet()?.querySelector("textarea") !== null, "编辑面板到数");
    const link = [...editSheet()!.querySelectorAll<HTMLAnchorElement>("a")].find((element) => element.textContent?.includes("在审核台打开"));
    await click(link);
    await waitFor(() => pathname !== "/bank", "跳到审核台");
    expect(pathname).toBe("/documents/doc-1/review");
    expect(search).toBe("?question=q-1");
  });

  it("对照开着：Tab 从编辑面板最后一个可聚焦元素进到原卷对照；在对照里按 Esc 只收起对照，编辑面板还在、焦点回到「原卷对照」", async () => {
    window.localStorage.setItem("jianti.bank.compareOpen", "1");
    await renderPage("/bank?edit=q-1");
    await waitFor(() => editSheet()?.querySelector("textarea") !== null && compareSheet() !== null, "两块面板都开着");
    const focusable = [...editSheet()!.querySelectorAll<HTMLElement>("a[href], button:not([disabled]), input:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex='-1'])")];
    focusable[focusable.length - 1]!.focus();
    await keyOn(document.activeElement, "Tab");
    expect(compareSheet()!.contains(document.activeElement)).toBe(true);

    await keyOn(document.activeElement, "Escape");
    await flushMotion();
    expect(compareSheet()).toBeNull();
    expect(editSheet()).not.toBeNull();
    expect(currentParams().get("edit")).toBe("q-1");
    expect(window.localStorage.getItem("jianti.bank.compareOpen")).toBe("0");
    expect(document.activeElement?.textContent).toContain("原卷对照");
  });

  it("保存成功后卡片轻闪（.flash），并重新请求题库总览", async () => {
    on("PATCH", "/api/questions/q-1", () => jsonResponse(questionDetail("q-1")));
    await renderPage("/bank?edit=q-1");
    await waitFor(() => editSheet()?.querySelector("textarea") !== null, "编辑面板到数");
    const before = overviewCalls().length;
    await typeValue(editSheet()!.querySelector("textarea"), "新题干");
    await click(buttonByText(editSheet()!, "保存"));
    await waitFor(() => overviewCalls().length > before, "保存后重新请求总览");
    await waitFor(() => query('[data-question-card="q-1"]')?.classList.contains("flash") ?? false, "卡片轻闪");
    expect(callsTo("PATCH", "/api/questions/q-1")[0]!.body).toEqual({ stem: "新题干" });
    expect(toastText()).toContain("已保存第 1 题");
  });
});

describe("BankPage——页头", () => {
  function viewTab(title: string): HTMLButtonElement {
    return query<HTMLButtonElement>(`[role="tablist"][aria-label="题库视图"] button[title="${title}"]`)!;
  }

  it("标题是「题库」（原「我的题库」）；视图切换：选中态跟随 URL 的 view，点「平铺」→ URL view=tiles（replace）", async () => {
    await renderPage("/bank");
    expect(query("h1")!.textContent).toBe("题库");
    expect(viewTab("列表").getAttribute("aria-selected")).toBe("true");
    expect(viewTab("平铺").getAttribute("aria-selected")).toBe("false");

    await click(viewTab("平铺"));
    await waitFor(() => currentParams().get("view") === "tiles", "view=tiles");
    expect(viewTab("平铺").getAttribute("aria-selected")).toBe("true");
    expect(query(".question-cards")!.className).toContain("tiles");
    expect(overviewCalls()).toHaveLength(1); // view 是纯展示，不进请求
  });

  it("从 view=tiles 进来时「平铺」选中；点「列表」回到默认（URL 里不写 view），页码不变", async () => {
    on("GET", "/api/bank/overview", () => jsonResponse(overview({ pagination: { page: 2, pageCount: 3, pageSize: 30, total: 90 } })));
    await renderPage("/bank?view=tiles&page=2");
    expect(viewTab("平铺").getAttribute("aria-selected")).toBe("true");
    expect(viewTab("列表").getAttribute("aria-selected")).toBe("false");

    await click(viewTab("列表"));
    await waitFor(() => !currentParams().has("view"), "回到列表");
    expect(currentParams().get("page")).toBe("2");
    expect(viewTab("列表").getAttribute("aria-selected")).toBe("true");
  });

  it("首次加载（还没有数据）：骨架行 + 「正在加载题库…」，页头已在", async () => {
    const gate = deferred();
    on("GET", "/api/bank/overview", async () => {
      await gate.promise;
      return jsonResponse(overview());
    });
    await mounted.render(<Harness entry="/bank" />);
    expect(query("h1")!.textContent).toBe("题库");
    expect(document.querySelectorAll(".ui-skel-row.question")).toHaveLength(6);
    expect(query('.ui-skel-rows [role="status"]')!.textContent).toBe("正在加载题库…");
    await act(async () => {
      gate.resolve();
    });
    await waitFor(() => query(".bank-explorer") !== null, "加载完成");
    expect(query(".ui-skel-rows")).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// 14 D4：题库范围切换、公共题只读、共享到校本库
// ---------------------------------------------------------------------------

describe("BankPage——题库范围（14 D4）", () => {
  function scopeRadio(label: string): HTMLButtonElement {
    const radios = [...document.querySelectorAll<HTMLButtonElement>('[role="radiogroup"][aria-label="题库范围"] [role="radio"]')];
    const found = radios.find((radio) => radio.textContent === label);
    if (!found) throw new Error(`没有「${label}」这个范围`);
    return found;
  }

  it("默认「全部」：请求不带 scope，地址栏也不写；四个范围按钮齐全", async () => {
    await renderPage("/bank");
    expect(overviewCalls()[0]!.url.searchParams.has("scope")).toBe(false);
    expect(scopeRadio("全部").getAttribute("aria-checked")).toBe("true");
    expect(["全部", "我的", "校本", "公共"].every((label) => scopeRadio(label))).toBe(true);
  });

  it("带 ?scope=mine 进来：首屏请求带 scope=mine、「我的」选中、面包屑根节点随范围变", async () => {
    await renderPage("/bank?scope=mine");
    expect(overviewCalls()[0]!.url.searchParams.get("scope")).toBe("mine");
    expect(scopeRadio("我的").getAttribute("aria-checked")).toBe("true");
    expect(query(".explorer-addressbar")!.textContent).toContain("我的题库");
  });

  it("切换范围：地址栏 scope 更新、回到第 1 页、重新请求带新 scope；切回「全部」去掉 scope", async () => {
    await renderPage("/bank?page=2");
    await click(scopeRadio("公共"));
    await waitFor(() => currentParams().get("scope") === "public", "scope=public 进地址栏");
    await waitFor(() => overviewCalls().some((call) => call.url.searchParams.get("scope") === "public"), "带 scope=public 的请求");
    const last = overviewCalls().find((call) => call.url.searchParams.get("scope") === "public")!;
    expect(last.url.searchParams.has("page") ? last.url.searchParams.get("page") : "1").toBe("1");
    expect(currentParams().has("page")).toBe(false);
    expect(query(".explorer-addressbar")!.textContent).toContain("公共题库");

    await click(scopeRadio("全部"));
    await waitFor(() => !currentParams().has("scope"), "scope 从地址栏消失");
    await waitFor(() => !overviewCalls()[overviewCalls().length - 1]!.url.searchParams.has("scope"), "重新请求不带 scope");
  });

  it("换到「校本」/「公共」范围时退出当前文件夹（那里没有文件夹内容）", async () => {
    await renderPage("/bank?folderId=f-1");
    await click(scopeRadio("校本"));
    await waitFor(() => currentParams().get("scope") === "school", "scope=school");
    expect(currentParams().has("folderId")).toBe(false);
  });

  it("各范围的空态文案不同", async () => {
    on("GET", "/api/bank/overview", () => jsonResponse(overview({ items: [], pagination: { page: 1, pageCount: 0, pageSize: 30, total: 0 } })));
    await renderPage("/bank?scope=public");
    await waitFor(() => query(".explorer-empty") !== null, "公共空态");
    expect(query(".explorer-empty")!.textContent).toContain("公共题库暂时还没有题目");
    await click(scopeRadio("校本"));
    await waitFor(() => query(".explorer-empty")?.textContent?.includes("校本库里还没有题目") === true, "校本空态");
    await click(scopeRadio("我的"));
    await waitFor(() => query(".explorer-empty")?.textContent?.includes("你还没有自己的题目") === true, "我的空态");
  });

  it("公共题卡片：标「公共」、没有编辑；选中公共题后浮动条没有移动 / 删除 / 共享，只有去组卷", async () => {
    on("GET", "/api/bank/overview", () =>
      jsonResponse(
        overview({
          items: [
            makeQuestion({ id: "q-1", stem: "私人题", visibility: "private" }),
            makeQuestion({ id: "q-2", stem: "公共题", visibility: "public" }),
          ],
        }),
      ),
    );
    await renderPage("/bank");
    expect(query('[data-question-card="q-2"] [data-origin-badge="public"]')?.textContent).toBe("公共");
    expect(query('[data-question-card="q-1"] [data-origin-badge]')).toBeNull();
    expect(query('[data-question-card="q-2"] .edit-action')).toBeNull();
    expect(query('[data-question-card="q-1"] .edit-action')).not.toBeNull();

    await click(query('[data-question-card="q-2"] .question-check'));
    await flushMotion();
    expect(query(".bank-selection-bar")).not.toBeNull();
    expect(query(".bank-selection-bar .move-selected")).toBeNull();
    expect(query(".bank-delete-selected")).toBeNull();
    expect(query("[data-share-selected]")).toBeNull();
    expect(query('.bank-selection-bar a[href="/papers/new?ids=q-2"]')).not.toBeNull();

    // 再选上私人题：仍是混选，仍然只读
    await click(query('[data-question-card="q-1"] .question-check'));
    expect(query(".bank-delete-selected")).toBeNull();
  });
});

describe("BankPage——共享到校本库（14 D4）", () => {
  const twoPrivate = () =>
    overview({
      items: [
        makeQuestion({ id: "q-1", stem: "第一题", visibility: "private" }),
        makeQuestion({ id: "q-2", stem: "第二题", visibility: "private" }),
      ],
    });

  it("批量共享：确认框说明同校可见、可被学校管理员下架；确认后 POST，成功提示条数、清选择、重新请求总览", async () => {
    on("GET", "/api/bank/overview", () => jsonResponse(twoPrivate()));
    on("POST", "/api/questions/visibility", () => jsonResponse({ updated: 2, items: [] }));
    await renderPage("/bank");
    await click(query('[data-question-card="q-1"] .question-check'));
    await click(query('[data-question-card="q-2"] .question-check'));
    const before = overviewCalls().length;

    await click(query("[data-share-selected]"));
    const dialog = queryDialog("共享到校本库");
    expect(dialog).not.toBeNull();
    expect(dialog!.textContent).toContain("同校教师");
    expect(dialog!.textContent).toContain("学校管理员");
    expect(callsTo("POST", "/api/questions/visibility")).toHaveLength(0);

    await confirmIn("共享到校本库");
    await waitFor(() => callsTo("POST", "/api/questions/visibility").length === 1, "共享请求");
    expect(callsTo("POST", "/api/questions/visibility")[0]!.body).toEqual({ questionIds: ["q-1", "q-2"], visibility: "school" });
    await waitFor(() => toastText().includes("已共享 2 道题到校本库"), "成功提示");
    await waitFor(() => overviewCalls().length > before, "共享后重新请求总览");
    await flushMotion();
    expect(query(".question-basket-trigger")).toBeNull();
  });

  it("确认框点取消：不发请求、选择保留", async () => {
    on("GET", "/api/bank/overview", () => jsonResponse(twoPrivate()));
    on("POST", "/api/questions/visibility", () => jsonResponse({ updated: 2, items: [] }));
    await renderPage("/bank");
    await click(query('[data-question-card="q-1"] .question-check'));
    await click(query("[data-share-selected]"));
    await cancelIn("共享到校本库");
    await flushMotion();
    expect(callsTo("POST", "/api/questions/visibility")).toHaveLength(0);
    expect(query(".question-basket-trigger")).not.toBeNull();
  });

  it("question_not_in_bank（422）在浮动条上给中文提示，选择保留", async () => {
    on("GET", "/api/bank/overview", () => jsonResponse(twoPrivate()));
    on("POST", "/api/questions/visibility", () => problem(422, "question_not_in_bank"));
    await renderPage("/bank");
    await click(query('[data-question-card="q-1"] .question-check'));
    await click(query("[data-share-selected]"));
    await confirmIn("共享到校本库");
    await waitFor(() => query("[data-bulk-actions-error]") !== null, "浮动条错误");
    expect(query("[data-bulk-actions-error]")!.textContent).toContain("还没入库");
    expect(query(".question-basket-trigger")).not.toBeNull();
  });

  it("404（有题不是自己的 / 已不存在）映射成中文，整批没改动的说明", async () => {
    on("GET", "/api/bank/overview", () => jsonResponse(twoPrivate()));
    on("POST", "/api/questions/visibility", () => problem(404, "not_found", "Not Found"));
    await renderPage("/bank");
    await click(query('[data-question-card="q-1"] .question-check'));
    await click(query("[data-share-selected]"));
    await confirmIn("共享到校本库");
    await waitFor(() => query("[data-bulk-actions-error]") !== null, "浮动条错误");
    const text = query("[data-bulk-actions-error]")!.textContent!;
    expect(text).toContain("不是你创建的题");
    expect(text).not.toContain("Not Found");
  });

  it("取消共享只在「我的」范围里出现：全部范围的校本卡片没有；「我的」里批量取消共享 POST private", async () => {
    const schoolCards = overview({
      items: [makeQuestion({ id: "q-9", stem: "已共享", visibility: "school" })],
    });
    on("GET", "/api/bank/overview", () => jsonResponse(schoolCards));
    on("POST", "/api/questions/visibility", () => jsonResponse({ updated: 1, items: [] }));

    await renderPage("/bank");
    expect(query('[data-question-card="q-9"] [data-origin-badge="school"]')?.textContent).toBe("校本");
    expect(query('[data-question-card="q-9"] [data-unshare-action]')).toBeNull();
    await click(query('[data-question-card="q-9"] .question-check'));
    expect(query("[data-unshare-selected]")).toBeNull();
    await mounted.unmount();

    mounted = createUiMount();
    client.clear();
    await renderPage("/bank?scope=mine");
    await click(query('[data-question-card="q-9"] .question-check'));
    await click(query("[data-unshare-selected]"));
    expect(queryDialog("取消共享")!.textContent).toContain("已经被同事组进试卷或作业的，仍可继续使用");
    await confirmIn("取消共享");
    await waitFor(() => callsTo("POST", "/api/questions/visibility").length === 1, "取消共享请求");
    expect(callsTo("POST", "/api/questions/visibility")[0]!.body).toEqual({ questionIds: ["q-9"], visibility: "private" });
    await waitFor(() => toastText().includes("已取消共享 1 道题"), "成功提示");
  });

  it("单题快捷操作：卡片上「共享到校本库」→ 同一份确认 → POST 单题；失败走页面级提示（中文）", async () => {
    on("GET", "/api/bank/overview", () => jsonResponse(twoPrivate()));
    on("POST", "/api/questions/visibility", () => problem(422, "question_not_in_bank"));
    await renderPage("/bank");
    await click(query('[data-question-card="q-2"] [data-share-action]'));
    await confirmIn("共享到校本库");
    await waitFor(() => callsTo("POST", "/api/questions/visibility").length === 1, "单题共享请求");
    expect(callsTo("POST", "/api/questions/visibility")[0]!.body).toEqual({ questionIds: ["q-2"], visibility: "school" });
    await waitFor(() => query(".bank-notice.error") !== null, "页面级错误");
    expect(query(".bank-notice.error")!.textContent).toContain("还没入库");
    // 没勾选任何题，所以浮动条不出现，错误不会串到条上
    expect(query("[data-bulk-actions-error]")).toBeNull();
  });
});
