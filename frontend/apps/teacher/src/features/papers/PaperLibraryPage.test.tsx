// @vitest-environment happy-dom
/**
 * 试卷库页（Task 14，画板 J-Papers）的集成契约——Approach B：真 `createQueryClient()` + 全局打桩的 `fetch` +
 * `MemoryRouter`，整页挂载真子组件（`PaperFolderTree` / `PaperTable` / `PaperDetailsPanel` / 三种对话框）。
 *
 * 重点：所有写操作之后，页面上的新数据**只来自重新请求的 `/paper-library`**（hook 负责失效，组件不做本地修补）——
 * 用例用挂起的第二次请求证明「请求回来之前页面还是旧的」。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, type ReactElement } from "react";
import { MemoryRouter, Route, Routes, useLocation, useNavigate, type NavigateFunction } from "react-router";
import { QueryClientProvider, type QueryClient } from "@tanstack/react-query";

import { createQueryClient } from "@jianti/api-client";

import { expectSelectValue, findSelect, flushMotion, pickOption, readOptions } from "@jianti/ui/test-utils";

import { buttonByText, click, createMount, typeInto, type Mounted } from "../settings/shared/domTestUtils";
import { makeFolder, makeLibrary, makePaper, makeSummary, type PaperLibrary } from "./libraryFixtures";
import { PaperLibraryPage } from "./PaperLibraryPage";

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

function problem(status: number, code: string, detail = "服务端文案"): Response {
  return jsonResponse({ type: "about:blank", title: code, status, code, detail, extra: {}, retryable: false }, status);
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

const libraryCalls = () => callsTo("GET", "/api/paper-library");

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((settle) => {
    resolve = settle;
  });
  return { promise, resolve };
}

// ---------------------------------------------------------------------------
// 夹具：九年级上 /（单元测试、期中复习）、专项练习；四份卷
// ---------------------------------------------------------------------------

const FOLDERS = [
  makeFolder({ id: "f-g9", name: "九年级上", parentId: null, paperCount: 0 }),
  makeFolder({ id: "f-unit", name: "单元测试", parentId: "f-g9", paperCount: 1 }),
  makeFolder({ id: "f-mid", name: "期中复习", parentId: "f-g9", paperCount: 1 }),
  makeFolder({ id: "f-special", name: "专项练习", parentId: null, paperCount: 1 }),
];

const PAPERS = [
  makeSummary({ id: "p-1", title: "方程与不等式周测", folderId: "f-unit", questionCount: 2, totalScore: 10, updatedAt: "2026-09-24T08:00:00Z" }),
  makeSummary({ id: "p-2", title: "九年级数学期中复习卷", folderId: "f-mid", presetKey: "zhongkao_math", questionCount: 20, totalScore: 100, updatedAt: "2026-09-26T08:00:00Z" }),
  makeSummary({ id: "p-3", title: "文言文阅读专项练习", subject: "语文", folderId: "f-special", presetKey: "daily_homework", questionCount: 8, totalScore: 40, updatedAt: "2026-09-22T08:00:00Z" }),
  makeSummary({ id: "p-4", title: "开学摸底 · 英语", subject: "英语", folderId: null, questionCount: 30, totalScore: 100, updatedAt: "2026-09-02T08:00:00Z" }),
];

function library(over: Partial<PaperLibrary> = {}): PaperLibrary {
  return makeLibrary({ folders: FOLDERS, papers: PAPERS, ...over });
}

// ---------------------------------------------------------------------------
// 挂载
// ---------------------------------------------------------------------------

let mounted: Mounted;
let client: QueryClient;
let currentPath = "";
let currentSearch = "";
let navigateTo: NavigateFunction | null = null;

function LocationProbe(): null {
  const location = useLocation();
  currentPath = location.pathname;
  currentSearch = location.search;
  navigateTo = useNavigate();
  return null;
}

function Harness({ entry }: { entry: string }): ReactElement {
  return (
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[entry]}>
        <Routes>
          <Route path="/papers" element={<PaperLibraryPage />} />
          <Route path="/papers/:paperId" element={<p className="builder-probe">组卷页</p>} />
          <Route path="/bank" element={<p className="bank-probe">题库</p>} />
        </Routes>
        <LocationProbe />
      </MemoryRouter>
    </QueryClientProvider>
  );
}

function q<T extends Element = HTMLElement>(selector: string): T | null {
  return mounted.container.querySelector<T>(selector);
}

function qa<T extends Element = HTMLElement>(selector: string): T[] {
  return [...mounted.container.querySelectorAll<T>(selector)];
}

const params = () => new URLSearchParams(currentSearch);
const tree = () => q('nav[aria-label="试卷文件夹"]')!;
const details = () => q('aside[aria-label="试卷详情"]')!;
const rowTitles = () => qa(".paper-row .paper-row-title").map((element) => element.textContent);
const row = (id: string) => q(`.paper-row[data-paper-id="${id}"]`);
// 卷库自己的对话框（LibraryDialogFrame）是 role=dialog；09c 起确认框用 `@jianti/ui` 的 ConfirmDialog（role=alertdialog，挂在 body）。
const dialog = () => document.querySelector<HTMLElement>('[role="dialog"],[role="alertdialog"]');

function treeButton(label: string): HTMLButtonElement | undefined {
  return [...tree().querySelectorAll<HTMLButtonElement>(".paper-folder-item")].find((button) =>
    button.querySelector(".paper-folder-name")?.textContent === label,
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

async function waitForFake(predicate: () => boolean, label: string): Promise<void> {
  for (let attempt = 0; attempt < 80; attempt += 1) {
    if (predicate()) return;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10);
    });
  }
  throw new Error(`等待超时：${label}`);
}

async function renderPage(entry = "/papers"): Promise<void> {
  await mounted.render(<Harness entry={entry} />);
  await waitFor(() => q(".paper-row, .paper-library-empty") !== null, "卷库列表挂载");
}

async function doubleClick(element: Element | null): Promise<void> {
  if (!element) throw new Error("doubleClick: 元素不存在");
  await act(async () => {
    element.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
  });
}

async function pressKey(element: Element | null, key: string): Promise<void> {
  if (!element) throw new Error("pressKey: 元素不存在");
  await act(async () => {
    element.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true }));
  });
}

beforeEach(() => {
  mounted = createMount();
  client = createQueryClient();
  currentPath = "";
  currentSearch = "";
  navigateTo = null;
  installFetch();
  on("GET", "/api/paper-library", () => jsonResponse(library()));
  on("GET", "/api/papers/p-1", () => jsonResponse(makePaper({ id: "p-1", title: "方程与不等式周测", folderId: "f-unit" })));
  on("GET", "/api/tenant/settings", () => jsonResponse({ teacherMode: "personal" }));
});

afterEach(async () => {
  await mounted.unmount();
  client.clear();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

// ---------------------------------------------------------------------------

describe("PaperLibraryPage——页眉、文件夹树与列表", () => {
  it("页眉：面包屑、总数、新建试卷 → /papers/new", async () => {
    await renderPage();
    expect(q(".paper-library-page .eyebrow")?.textContent).toBe("备课 / 卷库");
    expect(q(".paper-library-page h1")?.textContent).toBe("卷库");
    expect(q(".paper-library-count")?.textContent).toBe("4 份试卷 · 组卷保存后自动放到这里");
    expect(q<HTMLAnchorElement>(".paper-library-new")?.getAttribute("href")).toBe("/papers/new");
  });

  it("文件夹树：全部 (4)、根目录 (1)、文件夹按层级缩进，计数是直属试卷数；可折叠", async () => {
    await renderPage();
    const count = (label: string) => treeButton(label)?.querySelector(".paper-folder-count")?.textContent;
    expect(count("全部试卷")).toBe("4");
    expect(count("根目录")).toBe("1");
    expect(count("九年级上")).toBe("0");
    expect(count("单元测试")).toBe("1");
    expect(count("专项练习")).toBe("1");
    // 同级按名称排序：九（jiu）< 专（zhuan）；子文件夹缩进一层。
    const names = qa(".paper-folder-row .paper-folder-name").map((element) => element.textContent);
    expect(names).toEqual(["九年级上", "单元测试", "期中复习", "专项练习"]);
    expect(q('.paper-folder-row[data-folder-id="f-unit"]')?.getAttribute("data-depth")).toBe("1");

    const toggle = q<HTMLButtonElement>('.paper-folder-row[data-folder-id="f-g9"] .paper-folder-toggle')!;
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    await click(toggle);
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(treeButton("单元测试")).toBeUndefined();
  });

  it("列表列：名称、学科、题数、总分、版式（预设名）、文件夹路径、修改时间；默认最近修改在前", async () => {
    await renderPage();
    expect(rowTitles()).toEqual(["九年级数学期中复习卷", "方程与不等式周测", "文言文阅读专项练习", "开学摸底 · 英语"]);
    const cells = [...row("p-2")!.querySelectorAll('[role="gridcell"]')].map((cell) => cell.textContent);
    expect(cells).toEqual(["九年级数学期中复习卷", "数学", "20", "100", "中考数学", "九年级上 / 期中复习", "9月26日"]);
    expect(row("p-4")!.querySelectorAll('[role="gridcell"]')[5]?.textContent).toBe("根目录");
  });

  it("名称列有 title 供省略号 tooltip；学科 / 版式 / 文件夹列携带 library.css 窄容器规则要用的类名", async () => {
    await renderPage();
    const p2 = row("p-2")!;
    expect(p2.querySelector(".paper-row-title")?.getAttribute("title")).toBe("九年级数学期中复习卷");
    // library.css 的两级 `@container` 靠这些类名把学科 / 版式 / 文件夹列在中栏变窄时依次隐去
    // （720px 先收版式 / 文件夹，500px 再收学科——三栏布局在 1280 宽下中栏只剩约 420px，两级都要触发）。
    expect(p2.querySelector(".paper-row-subject")?.textContent).toBe("数学");
    expect(p2.querySelector(".paper-row-version")?.textContent).toBe("中考数学");
    expect(p2.querySelector(".paper-row-folder")?.textContent).toBe("九年级上 / 期中复习");
    // 表头与数据行共用同一份列类名，容器查询才能同时收起表头对应的格子。
    const head = q(".paper-row-head")!;
    expect(head.querySelector(".paper-row-subject")?.textContent).toBe("学科");
    expect(head.querySelector(".paper-row-version")?.textContent).toBe("版式");
    expect(head.querySelector(".paper-row-folder")?.textContent).toBe("文件夹");
  });

  it("点文件夹改 URL（push）并只列直属试卷；根目录 = folder=root；全部试卷去掉参数", async () => {
    await renderPage();
    await click(treeButton("单元测试"));
    expect(params().get("folder")).toBe("f-unit");
    expect(treeButton("单元测试")?.getAttribute("aria-current")).toBe("true");
    expect(rowTitles()).toEqual(["方程与不等式周测"]);

    await click(treeButton("根目录"));
    expect(params().get("folder")).toBe("root");
    expect(rowTitles()).toEqual(["开学摸底 · 英语"]);

    await click(treeButton("全部试卷"));
    expect(params().has("folder")).toBe(false);
    expect(rowTitles()).toHaveLength(4);

    await act(async () => {
      void navigateTo?.(-1);
    });
    expect(params().get("folder")).toBe("root");
    expect(libraryCalls()).toHaveLength(1);
  });

  it("地址里的文件夹不存在时回落全部试卷", async () => {
    await renderPage("/papers?folder=gone");
    expect(rowTitles()).toHaveLength(4);
    expect(treeButton("全部试卷")?.getAttribute("aria-current")).toBe("true");
  });

  it("排序下拉与列表 / 网格切换写 URL", async () => {
    await renderPage();
    await pickOption("排序", "题数", mounted.container);
    expect(params().get("sort")).toBe("questions");
    expect(rowTitles()).toEqual(["开学摸底 · 英语", "九年级数学期中复习卷", "文言文阅读专项练习", "方程与不等式周测"]);

    await click(buttonByText(q('section[aria-label="试卷列表"]')!, "网格"));
    expect(params().get("view")).toBe("grid");
    expect(q(".paper-row")).toBeNull();
    expect(qa(".paper-tile")).toHaveLength(4);
    expect(buttonByText(q('section[aria-label="试卷列表"]')!, "网格")?.getAttribute("aria-pressed")).toBe("true");
  });

  it("检索 300ms 防抖后才写 URL（replace），全局检索命中文件夹路径", async () => {
    vi.useFakeTimers();
    await mounted.render(<Harness entry="/papers?folder=root" />);
    await waitForFake(() => q(".paper-row") !== null, "卷库挂载");
    const input = q<HTMLInputElement>('input[aria-label="搜索试卷"]')!;

    for (const value of ["九", "九年", "九年级", "九年级上"]) {
      await typeInto(input, value);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(100);
      });
    }
    expect(params().has("q")).toBe(false);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(300);
    });
    expect(params().get("q")).toBe("九年级上");
    expect(params().get("folder")).toBe("root");
    // 全局：根目录视图下也能搜到「九年级上」文件夹里的卷（按路径命中）。
    expect(rowTitles()).toEqual(["九年级数学期中复习卷", "方程与不等式周测"]);

    // replace：后退直接离开这个唯一条目（MemoryRouter 停在原地）。
    await act(async () => {
      void navigateTo?.(-1);
    });
    expect(params().get("q")).toBe("九年级上");
  });

  it("空状态按情形说话", async () => {
    await renderPage("/papers?q=不存在的卷");
    expect(q(".paper-library-empty")?.textContent).toContain("没有找到“不存在的卷”相关的试卷");

    await click(treeButton("九年级上"));
    expect(q(".paper-library-empty")?.textContent).toContain("这个文件夹里还没有试卷");
  });

  it("一份试卷都没有：去题库选题组一份", async () => {
    on("GET", "/api/paper-library", () => jsonResponse(makeLibrary()));
    await renderPage();
    expect(q(".paper-library-empty")?.textContent).toContain("还没有试卷，去题库选题组一份");
    expect(q<HTMLAnchorElement>(".paper-library-empty a")?.getAttribute("href")).toBe("/bank");
  });
});

describe("PaperLibraryPage——选中与详情", () => {
  it("点行 = 选中（push paper=），详情出元信息与缩略图", async () => {
    await renderPage();
    await click(row("p-1"));
    expect(params().get("paper")).toBe("p-1");
    expect(row("p-1")?.getAttribute("aria-selected")).toBe("true");
    await waitFor(() => details().querySelector(".paper-sheet") !== null, "缩略图");

    expect(details().querySelector(".paper-details-title")?.textContent).toBe("方程与不等式周测");
    const kv = [...details().querySelectorAll(".paper-details-kv > dd")].map((element) => element.textContent);
    expect(kv).toEqual(["初中 · 数学", "2 题，1 个板块", "10 分", "课堂测试 · 单栏 · A4", "9月24日"]);
    expect(details().querySelector(".paper-thumb .paper-sheet h1")?.textContent).toBe("方程与不等式周测");
    expect(callsTo("GET", "/api/papers/p-1")).toHaveLength(1);

    const link = (text: string) =>
      [...details().querySelectorAll<HTMLAnchorElement>("a")].find((anchor) => anchor.textContent === text);
    expect(link("继续编辑")?.getAttribute("href")).toBe("/papers/p-1");
    expect(link("打印学生卷")?.getAttribute("href")).toBe("/papers/p-1/print");
    expect(link("打印学生卷")?.getAttribute("target")).toBe("_blank");
    expect(link("打印答案卷")?.getAttribute("href")).toBe("/papers/p-1/print/answers");
    // 个人模式不显示「布置为作业」（学校模式的用例见下方 13 Task 14）。
    expect(details().textContent).not.toContain("布置为作业");

    await act(async () => {
      void navigateTo?.(-1);
    });
    expect(params().has("paper")).toBe(false);
  });

  it("没选中时详情给提示，不请求试卷", async () => {
    await renderPage();
    expect(details().textContent).toContain("选择一份试卷查看详情");
    expect(callsTo("GET", "/api/papers/p-1")).toHaveLength(0);
  });

  it("双击 / 回车 = 继续编辑", async () => {
    await renderPage();
    await doubleClick(row("p-1"));
    expect(currentPath).toBe("/papers/p-1");

    await act(async () => {
      void navigateTo?.(-1);
    });
    await waitFor(() => row("p-2") !== null, "回到卷库");
    await pressKey(row("p-2"), "Enter");
    expect(currentPath).toBe("/papers/p-2");
  });

  it("重命名 → PATCH；新名字只来自重新请求的 /paper-library", async () => {
    await renderPage("/papers?paper=p-1");
    const gate = deferred();
    on("PATCH", "/api/papers/p-1", () => jsonResponse(makeSummary({ id: "p-1", title: "第一单元周测" })));

    await click(buttonByText(details(), "重命名"));
    const input = dialog()!.querySelector("input")!;
    expect(input.value).toBe("方程与不等式周测");
    on("GET", "/api/paper-library", async () => {
      await gate.promise;
      return jsonResponse(library({ papers: PAPERS.map((paper) => (paper.id === "p-1" ? { ...paper, title: "第一单元周测" } : paper)) }));
    });
    await typeInto(input, "第一单元周测");
    await click(buttonByText(dialog()!, "保存"));

    await waitFor(() => libraryCalls().length === 2, "改名后重新请求卷库");
    expect(callsTo("PATCH", "/api/papers/p-1")[0]!.body).toEqual({ title: "第一单元周测" });
    expect(dialog()).toBeNull();
    // 重新请求回来之前：还是旧名字（组件没有本地改名）。
    expect(row("p-1")?.querySelector(".paper-row-title")?.textContent).toBe("方程与不等式周测");

    gate.resolve();
    await waitFor(() => row("p-1")?.querySelector(".paper-row-title")?.textContent === "第一单元周测", "新名字");
  });

  it("移动到… → PATCH {folderId}；「未归档」= null；目标带完整路径", async () => {
    await renderPage("/papers?paper=p-1");
    on("PATCH", "/api/papers/p-1", () => jsonResponse(makeSummary({ id: "p-1", folderId: "f-mid" })));
    await click(buttonByText(details(), "移动到…"));
    const select = findSelect("移动到", dialog()!);
    expect(await readOptions(select)).toEqual([
      "未归档",
      "九年级上",
      "九年级上 / 单元测试",
      "九年级上 / 期中复习",
      "专项练习",
    ]);
    expectSelectValue(select, "九年级上 / 单元测试");

    on("GET", "/api/paper-library", () =>
      jsonResponse(library({ papers: PAPERS.map((paper) => (paper.id === "p-1" ? { ...paper, folderId: "f-mid" } : paper)) })),
    );
    await pickOption(select, "九年级上 / 期中复习");
    await click(buttonByText(dialog()!, "移动"));
    await waitFor(() => libraryCalls().length === 2, "移动后重新请求");
    expect(callsTo("PATCH", "/api/papers/p-1")[0]!.body).toEqual({ folderId: "f-mid" });
    await waitFor(() => row("p-1")?.querySelectorAll('[role="gridcell"]')[5]?.textContent === "九年级上 / 期中复习", "新位置");
  });

  it("删除：确认后 DELETE，列表重新请求，选中清掉", async () => {
    await renderPage("/papers?paper=p-1");
    on("DELETE", "/api/papers/p-1", () => jsonResponse(null, 204));
    await click(buttonByText(details(), "删除"));
    expect(dialog()?.textContent).toContain("永久删除试卷“方程与不等式周测”？此操作无法撤销。");

    on("GET", "/api/paper-library", () => jsonResponse(library({ papers: PAPERS.filter((paper) => paper.id !== "p-1") })));
    await click(buttonByText(dialog()!, "删除"));
    await waitFor(() => libraryCalls().length === 2, "删除后重新请求");
    expect(callsTo("DELETE", "/api/papers/p-1")).toHaveLength(1);
    await waitFor(() => row("p-1") === null, "列表里没有了");
    expect(params().has("paper")).toBe(false);
    await flushMotion();
    expect(dialog()).toBeNull();
  });

  it("已布置为作业：删除置灰并提示；服务端并发拒删时对话框显示 paper_assigned 文案", async () => {
    on("GET", "/api/paper-library", () =>
      jsonResponse(library({ papers: PAPERS.map((paper) => (paper.id === "p-1" ? { ...paper, assignmentCount: 2 } : paper)) })),
    );
    await renderPage("/papers?paper=p-1");
    const remove = buttonByText(details(), "删除")!;
    expect(remove.disabled).toBe(true);
    expect(details().textContent).toContain("已布置为作业，不能删除");

    // 列表里 assignmentCount 还是 0，但在这期间被布置了：服务端 409。
    on("GET", "/api/paper-library", () => jsonResponse(library()));
    await act(async () => {
      await client.invalidateQueries({ queryKey: ["papers"] });
    });
    await waitFor(() => buttonByText(details(), "删除")?.disabled === false, "删除可点");
    on("DELETE", "/api/papers/p-1", () => problem(409, "paper_assigned"));
    await click(buttonByText(details(), "删除"));
    await click(buttonByText(dialog()!, "删除"));
    await waitFor(() => dialog()?.querySelector('[role="alert"]') !== null, "错误文案");
    expect(dialog()?.querySelector('[role="alert"]')?.textContent).toBe("这份试卷已布置为作业，不能删除");
  });

  it("布置为作业（13 Task 14）：个人模式不渲染、学校模式渲染", async () => {
    await renderPage("/papers?paper=p-1");
    await waitFor(() => callsTo("GET", "/api/tenant/settings").length > 0, "读取教学模式");
    await flushMotion();
    expect(buttonByText(details(), "布置为作业")).toBeUndefined();

    on("GET", "/api/tenant/settings", () => jsonResponse({ teacherMode: "school" }));
    await act(async () => {
      await client.invalidateQueries({ queryKey: ["tenant"] });
    });
    await waitFor(() => buttonByText(details(), "布置为作业") !== undefined, "学校模式出现按钮");
  });

  it("布置为作业（13 Task 14）：空卷置灰；已布置过的卷照样可以再布置", async () => {
    on("GET", "/api/tenant/settings", () => jsonResponse({ teacherMode: "school" }));
    on("GET", "/api/paper-library", () =>
      jsonResponse(
        library({
          papers: PAPERS.map((paper) =>
            paper.id === "p-1" ? { ...paper, assignmentCount: 1 } : paper.id === "p-4" ? { ...paper, questionCount: 0 } : paper,
          ),
        }),
      ),
    );
    await renderPage("/papers?paper=p-1");
    await waitFor(() => buttonByText(details(), "布置为作业") !== undefined, "学校模式出现按钮");
    expect(buttonByText(details(), "布置为作业")?.disabled).toBe(false);

    on("GET", "/api/papers/p-4", () => jsonResponse(makePaper({ id: "p-4", title: "开学摸底 · 英语" })));
    await act(async () => {
      void navigateTo?.("/papers?paper=p-4");
    });
    await waitFor(() => details().querySelector(".paper-details-title")?.textContent === "开学摸底 · 英语", "切到空卷");
    const assign = buttonByText(details(), "布置为作业")!;
    expect(assign.disabled).toBe(true);
    expect(assign.title).toBe("空卷不能布置为作业");
  });

  it("复制一份 → POST copy，成功后选中新卷", async () => {
    await renderPage("/papers?paper=p-1");
    const copy = makeSummary({ id: "p-9", title: "方程与不等式周测（副本）", folderId: "f-unit", updatedAt: "2026-09-27T08:00:00Z" });
    on("POST", "/api/papers/p-1/copy", () => jsonResponse(copy, 201));
    on("GET", "/api/paper-library", () => jsonResponse(library({ papers: [...PAPERS, copy] })));
    on("GET", "/api/papers/p-9", () => jsonResponse(makePaper({ id: "p-9", title: "方程与不等式周测（副本）" })));

    await click(buttonByText(details(), "复制一份"));
    await waitFor(() => params().get("paper") === "p-9", "选中新卷");
    await waitFor(() => row("p-9") !== null, "新卷出现在列表（来自重新请求）");
    expect(callsTo("POST", "/api/papers/p-1/copy")).toHaveLength(1);
    expect(libraryCalls()).toHaveLength(2);
    await waitFor(() => details().querySelector(".paper-details-title")?.textContent === "方程与不等式周测（副本）", "详情换成新卷");
  });
});

describe("PaperLibraryPage——文件夹操作", () => {
  it("在当前文件夹下新建子文件夹 → POST {name, parentId}；新文件夹来自重新请求", async () => {
    await renderPage("/papers?folder=f-g9");
    on("POST", "/api/paper-folders", () => jsonResponse(makeFolder({ id: "f-new", name: "第三章", parentId: "f-g9" }), 201));
    await click(buttonByText(tree(), "新建"));
    expect(dialog()?.textContent).toContain("新建文件夹");

    on("GET", "/api/paper-library", () =>
      jsonResponse(library({ folders: [...FOLDERS, makeFolder({ id: "f-new", name: "第三章", parentId: "f-g9" })] })),
    );
    await typeInto(dialog()!.querySelector("input"), "第三章");
    await click(buttonByText(dialog()!, "新建"));
    await waitFor(() => libraryCalls().length === 2, "新建后重新请求");
    expect(callsTo("POST", "/api/paper-folders")[0]!.body).toEqual({ name: "第三章", parentId: "f-g9" });
    await waitFor(() => treeButton("第三章") !== undefined, "新文件夹出现在树里");
    expect(q('.paper-folder-row[data-folder-id="f-new"]')?.getAttribute("data-depth")).toBe("1");
  });

  it("在「全部试卷」下新建 = 根目录（parentId: null）；同名时对话框显示服务端错误", async () => {
    await renderPage();
    on("POST", "/api/paper-folders", () => problem(409, "duplicate_name"));
    await click(buttonByText(tree(), "新建"));
    await typeInto(dialog()!.querySelector("input"), "专项练习");
    await click(buttonByText(dialog()!, "新建"));
    await waitFor(() => dialog()?.querySelector('[role="alert"]') !== null, "错误文案");
    expect(callsTo("POST", "/api/paper-folders")[0]!.body).toEqual({ name: "专项练习", parentId: null });
    expect(dialog()?.querySelector('[role="alert"]')?.textContent).toBe("已有同名的文件夹或模板");
  });

  it("重命名文件夹 → PATCH {name}", async () => {
    await renderPage();
    on("PATCH", "/api/paper-folders/f-special", () => jsonResponse(makeFolder({ id: "f-special", name: "专题练习" })));
    await click(q('button[aria-label="重命名文件夹 专项练习"]'));
    await typeInto(dialog()!.querySelector("input"), "专题练习");
    await click(buttonByText(dialog()!, "保存"));
    await waitFor(() => libraryCalls().length === 2, "改名后重新请求");
    expect(callsTo("PATCH", "/api/paper-folders/f-special")[0]!.body).toEqual({ name: "专题练习" });
  });

  it("移动文件夹：目标排除自身与子孙，根目录 = parentId null", async () => {
    await renderPage();
    on("PATCH", "/api/paper-folders/f-g9", () => jsonResponse(makeFolder({ id: "f-g9", parentId: "f-special" })));
    await click(q('button[aria-label="移动文件夹 九年级上"]'));
    const select = findSelect("移动到", dialog()!);
    expect(await readOptions(select)).toEqual(["根目录", "专项练习"]);
    await pickOption(select, "专项练习");
    await click(buttonByText(dialog()!, "移动"));
    await waitFor(() => libraryCalls().length === 2, "移动后重新请求");
    expect(callsTo("PATCH", "/api/paper-folders/f-g9")[0]!.body).toEqual({ parentId: "f-special" });
  });

  it("删除非空文件夹：对话框显示 folder_not_empty 文案；删除当前文件夹成功后回到全部试卷", async () => {
    await renderPage("/papers?folder=f-g9");
    on("DELETE", "/api/paper-folders/f-g9", () => problem(409, "folder_not_empty"));
    await click(q('button[aria-label="删除文件夹 九年级上"]'));
    expect(dialog()?.textContent).toContain("删除文件夹“九年级上”？");
    await click(buttonByText(dialog()!, "删除"));
    await waitFor(() => dialog()?.querySelector('[role="alert"]') !== null, "错误文案");
    expect(dialog()?.querySelector('[role="alert"]')?.textContent).toBe("请先移走文件夹中的试卷和子文件夹，再删除此文件夹");
    expect(libraryCalls()).toHaveLength(1);

    await click(buttonByText(dialog()!, "取消"));
    await flushMotion();
    on("DELETE", "/api/paper-folders/f-special", () => jsonResponse(null, 204));
    await click(treeButton("专项练习"));
    await click(q('button[aria-label="删除文件夹 专项练习"]'));
    await click(buttonByText(dialog()!, "删除"));
    await waitFor(() => libraryCalls().length === 2, "删除后重新请求");
    expect(params().has("folder")).toBe(false);
  });
});
