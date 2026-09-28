// @vitest-environment happy-dom
/**
 * 班级学生页（docs/rebuild/13 Task 13，画板 J-Classes）的集成契约：真 `createQueryClient()` + 全局打桩的 `fetch` +
 * `MemoryRouter`，整页挂载真子组件（`ClassList` / `RosterPanel` / 三个对话框）。挂载用 `createUiMount`（带 UiProviders：
 * Dialog / Toast / useConfirm 都挂在 body 上）。
 *
 * 验收钩子：建班、重名错误提示、添加学生（含 R30 的可读提示）、关联账号下拉只列未关联账号、移出确认走 09c 对话框、
 * 归档切换。写操作之后的新数据只来自重新请求（hook 失效 `["classes"]`），组件不做本地修补。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, type ReactElement } from "react";
import { MemoryRouter, Route, Routes, useLocation } from "react-router";
import { QueryClientProvider, type QueryClient } from "@tanstack/react-query";

import { createQueryClient, type ClassDetail, type ClassSummary, type StudentAccount } from "@jianti/api-client";
import {
  $body,
  cancelIn,
  clickEl,
  confirmIn,
  createUiMount,
  dialogByTitle,
  flushMotion,
  pickOption,
  queryDialog,
  readOptions,
  typeValue,
  type UiMounted,
} from "@jianti/ui/test-utils";

import { ClassesPage } from "./ClassesPage";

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
    text: async () => (body === undefined ? "" : JSON.stringify(body)),
  } as unknown as Response;
}

function noContent(): Response {
  return { ok: true, status: 204, headers: new Headers(), json: async () => undefined, text: async () => "" } as unknown as Response;
}

const SERVER_DETAIL = "服务端原始文案不该出现";

function problem(status: number, code: string): Response {
  return jsonResponse({ type: "about:blank", title: code, status, code, detail: SERVER_DETAIL, extra: {}, retryable: false }, status);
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
// 夹具：两个在教班 + 一个已归档班；七(2)班三名学生（一名已关联账号）
// ---------------------------------------------------------------------------

function summary(over: Partial<ClassSummary> & { id: string; name: string }): ClassSummary {
  return { grade: "七年级", subject: "数学", schoolYear: "2026-2027", archived: false, studentCount: 0, myRole: "lead", ...over };
}

const C1 = summary({ id: "c-1", name: "七年级(1)班", studentCount: 45 });
const C2 = summary({ id: "c-2", name: "七年级(2)班", studentCount: 3 });
const C_OLD = summary({ id: "c-old", name: "六年级(3)班", grade: "六年级", schoolYear: "2025-2026", archived: true, studentCount: 40 });

function detail(base: ClassSummary, students: ClassDetail["students"]): ClassDetail {
  return { ...base, students };
}

const C2_STUDENTS: ClassDetail["students"] = [
  { id: "s-3", studentNo: "0903", name: "郑雨桐", seatNumber: "3", account: null },
  { id: "s-1", studentNo: "0901", name: "赵子涵", seatNumber: "1", account: { userId: "u-1", displayName: "赵子涵的账号" } },
  { id: "s-2", studentNo: "0902", name: "钱思远", seatNumber: null, account: null },
];

const ACCOUNTS: StudentAccount[] = [
  { userId: "u-1", displayName: "赵子涵的账号", email: "zzh@school.cn", linkedStudentId: "s-1" },
  { userId: "u-2", displayName: "郑雨桐的账号", email: "zyt@school.cn", linkedStudentId: null },
  { userId: "u-3", displayName: "孙一鸣的账号", email: null, linkedStudentId: "s-other" },
  { userId: "u-4", displayName: "钱思远的账号", email: null, linkedStudentId: null },
];

function stubBasics(classes: ClassSummary[] = [C1, C2, C_OLD]): void {
  on("GET", "/api/classes", () => jsonResponse(classes));
  on("GET", "/api/classes/c-1", () => jsonResponse(detail(C1, [])));
  on("GET", "/api/classes/c-2", () => jsonResponse(detail(C2, C2_STUDENTS)));
  on("GET", "/api/classes/c-old", () => jsonResponse(detail(C_OLD, [])));
  on("GET", "/api/classes/student-accounts", () => jsonResponse(ACCOUNTS));
}

// ---------------------------------------------------------------------------
// 挂载
// ---------------------------------------------------------------------------

let mounted: UiMounted;
let client: QueryClient;
let currentSearch = "";

function LocationProbe(): null {
  currentSearch = useLocation().search;
  return null;
}

function Harness({ entry }: { entry: string }): ReactElement {
  return (
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[entry]}>
        <Routes>
          <Route
            path="/classes"
            element={
              <>
                <ClassesPage now={new Date(2026, 8, 28)} />
                <LocationProbe />
              </>
            }
          />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>
  );
}

function q<T extends Element = HTMLElement>(selector: string): T | null {
  return document.querySelector<T>(selector);
}

function qa<T extends Element = HTMLElement>(selector: string): T[] {
  return [...document.querySelectorAll<T>(selector)];
}

const params = () => new URLSearchParams(currentSearch);
const classButtons = () => qa<HTMLButtonElement>(".class-item");
const rosterNames = () => qa("tbody tr .roster-name").map((cell) => cell.textContent);
const row = (studentId: string) => q<HTMLTableRowElement>(`tr[data-student-id="${studentId}"]`)!;
const toastText = () => $body(".ui-toasts")?.textContent ?? "";

function buttonIn(root: ParentNode, text: string): HTMLButtonElement {
  const hit = [...root.querySelectorAll<HTMLButtonElement>("button")].find((button) => button.textContent?.trim() === text);
  if (!hit) throw new Error(`找不到按钮「${text}」`);
  return hit;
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

async function renderPage(entry = "/classes"): Promise<void> {
  await mounted.render(<Harness entry={entry} />);
  await waitFor(() => q(".class-list") !== null, "班级页挂载");
}

async function openClass(classId: string): Promise<void> {
  await clickEl(q(`.class-item[data-class-id="${classId}"]`));
  await waitFor(() => q(`[data-roster-class="${classId}"] tbody tr`) !== null, `名单 ${classId} 加载`);
}

beforeEach(() => {
  mounted = createUiMount();
  client = createQueryClient();
  currentSearch = "";
  installFetch();
  stubBasics();
});

afterEach(async () => {
  await mounted.unmount();
  client.clear();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

// ---------------------------------------------------------------------------

describe("ClassesPage——布局与名单", () => {
  it("页头「班级学生」+ 任教班数与学生数；左栏只列在教班级、默认选中第一个；名单按学号排、显示座号与账号状态", async () => {
    await renderPage();
    expect(callsTo("GET", "/api/classes")[0]!.url.searchParams.get("includeArchived")).toBe("true");
    expect(q(".ui-page-header h1")?.textContent).toBe("班级学生");
    expect(q(".classes-summary")?.textContent).toBe("任教 2 个班共 48 名学生");
    expect(classButtons().map((button) => button.querySelector("b")?.textContent)).toEqual(["七年级(1)班", "七年级(2)班"]);
    expect(classButtons()[0]!.getAttribute("aria-current")).toBe("true");
    expect(classButtons()[1]!.textContent).toContain("七年级 · 数学 · 2026-2027 · 3 人");

    await openClass("c-2");
    expect(params().get("class")).toBe("c-2");
    expect(rosterNames()).toEqual(["赵子涵", "钱思远", "郑雨桐"]);
    expect(q(".roster-title")?.textContent).toContain("3 名学生 · 已关联账号 1");
    expect(row("s-1").textContent).toContain("赵子涵的账号");
    expect(row("s-1").querySelector("[data-unlink-account]")).not.toBeNull();
    expect(row("s-2").querySelector("[data-account-state]")?.textContent).toBe("未关联");
    expect(row("s-2").querySelector(".roster-seat")?.textContent).toBe("—");
    expect(row("s-2").querySelector("[data-link-account]")).not.toBeNull();
    // 画板里的「导入名单」（14 阶段）与「近 5 次得分率」列（没有接口）不做；界面不写「AI」。
    expect(document.body.textContent).not.toContain("导入名单");
    expect(document.body.textContent).not.toContain("得分率");
    expect(document.body.textContent).not.toMatch(/AI/);
  });

  it("搜索与账号状态筛选只在前端过滤，不发请求", async () => {
    await renderPage("/classes?class=c-2");
    await waitFor(() => rosterNames().length === 3, "名单加载");
    const before = calls.length;

    await typeValue(q('input[aria-label="搜索学生"]'), "钱");
    expect(rosterNames()).toEqual(["钱思远"]);
    await typeValue(q('input[aria-label="搜索学生"]'), "");
    await pickOption("账号状态", "已关联");
    expect(rosterNames()).toEqual(["赵子涵"]);
    await pickOption("账号状态", "未关联");
    expect(rosterNames()).toEqual(["钱思远", "郑雨桐"]);
    await typeValue(q('input[aria-label="搜索学生"]'), "赵");
    expect(q(".roster-empty")?.textContent).toContain("没有符合条件的学生");
    expect(calls.length).toBe(before);
  });
});

describe("ClassesPage——新建班级", () => {
  it("填名称、选年级提交：POST 带四个字段（默认学科取教学范围、学年取今天）；成功后关框、重取列表、选中新班、Toast", async () => {
    const created = summary({ id: "c-new", name: "八年级(5)班", grade: "八年级", studentCount: 0 });
    on("POST", "/api/classes", () => jsonResponse(created, 201));
    await renderPage();
    const listCallsBefore = callsTo("GET", "/api/classes").length;

    await clickEl(q("[data-create-class]"));
    const dialog = dialogByTitle("新建班级");
    await typeValue(dialog.querySelector('input[name="name"]'), "  八年级(5)班 ");
    await pickOption("年级", "八年级", dialog);
    // 重取列表时已经有了新班
    on("GET", "/api/classes", () => jsonResponse([C1, C2, created, C_OLD]));
    on("GET", "/api/classes/c-new", () => jsonResponse(detail(created, [])));
    await clickEl(dialog.querySelector("[data-create-class-submit]"));
    await flushMotion();

    expect(callsTo("POST", "/api/classes")[0]!.body).toEqual({
      name: "八年级(5)班",
      grade: "八年级",
      subject: "数学",
      schoolYear: "2026-2027",
    });
    await waitFor(() => queryDialog("新建班级") === null, "对话框关闭");
    await waitFor(() => callsTo("GET", "/api/classes").length > listCallsBefore, "列表重取");
    await waitFor(() => q('.class-item[data-class-id="c-new"]')?.getAttribute("aria-current") === "true", "选中新班");
    expect(params().get("class")).toBe("c-new");
    expect(toastText()).toContain("已创建班级 八年级(5)班");
  });

  it("名称为空时前端直接提示、不发请求", async () => {
    await renderPage();
    await clickEl(q("[data-create-class]"));
    const dialog = dialogByTitle("新建班级");
    await clickEl(dialog.querySelector("[data-create-class-submit]"));
    expect(dialog.querySelector('[role="alert"]')?.textContent).toBe("请填写班级名称");
    expect(callsTo("POST", "/api/classes")).toHaveLength(0);
  });

  it("同学年重名 409 duplicate_name：框内给可读提示（不是服务端原文），对话框不关、列表不重取", async () => {
    on("POST", "/api/classes", () => problem(409, "duplicate_name"));
    await renderPage();
    const listCallsBefore = callsTo("GET", "/api/classes").length;

    await clickEl(q("[data-create-class]"));
    const dialog = dialogByTitle("新建班级");
    await typeValue(dialog.querySelector('input[name="name"]'), "七年级(1)班");
    await clickEl(dialog.querySelector("[data-create-class-submit]"));
    await waitFor(() => dialog.querySelector('[role="alert"]') !== null, "错误提示");

    expect(dialog.querySelector('[role="alert"]')?.textContent).toContain("这一学年已经有同名的班级");
    expect(dialog.textContent).not.toContain(SERVER_DETAIL);
    expect(queryDialog("新建班级")).not.toBeNull();
    expect(callsTo("GET", "/api/classes").length).toBe(listCallsBefore);
  });
});

describe("ClassesPage——添加学生", () => {
  it("提交学号 / 姓名（座号留空 → null）；成功后关框、重取名单、Toast", async () => {
    on("POST", "/api/classes/c-2/students", () =>
      jsonResponse({ id: "s-4", studentNo: "0904", name: "孙一鸣", seatNumber: null, account: null }, 201),
    );
    await renderPage("/classes?class=c-2");
    await waitFor(() => rosterNames().length === 3, "名单加载");
    const detailCallsBefore = callsTo("GET", "/api/classes/c-2").length;

    await clickEl(buttonIn(q(".roster-actions")!, "添加学生"));
    const dialog = dialogByTitle("添加学生");
    expect(dialog.textContent).toContain("七年级(2)班");
    await typeValue(dialog.querySelector('input[name="studentNo"]'), " 0904 ");
    await typeValue(dialog.querySelector('input[name="name"]'), "孙一鸣");
    await clickEl(dialog.querySelector("[data-add-student-submit]"));
    await flushMotion();

    expect(callsTo("POST", "/api/classes/c-2/students")[0]!.body).toEqual({ studentNo: "0904", name: "孙一鸣", seatNumber: null });
    await waitFor(() => queryDialog("添加学生") === null, "对话框关闭");
    await waitFor(() => callsTo("GET", "/api/classes/c-2").length > detailCallsBefore, "名单重取");
    expect(toastText()).toContain("已把 孙一鸣 加入 七年级(2)班");
  });

  it("R30：409 duplicate_name 显示「你不任教的班级」这类可读提示，不展示原始错误", async () => {
    on("POST", "/api/classes/c-2/students", () => problem(409, "duplicate_name"));
    await renderPage("/classes?class=c-2");
    await waitFor(() => rosterNames().length === 3, "名单加载");

    await clickEl(buttonIn(q(".roster-actions")!, "添加学生"));
    const dialog = dialogByTitle("添加学生");
    await typeValue(dialog.querySelector('input[name="studentNo"]'), "0801");
    await typeValue(dialog.querySelector('input[name="name"]'), "周末");
    await clickEl(dialog.querySelector("[data-add-student-submit]"));
    await waitFor(() => dialog.querySelector('[role="alert"]') !== null, "错误提示");

    const alert = dialog.querySelector('[role="alert"]')!.textContent!;
    expect(alert).toContain("你不任教的班级");
    expect(alert).not.toContain("duplicate_name");
    expect(dialog.textContent).not.toContain(SERVER_DETAIL);
    expect(queryDialog("添加学生")).not.toBeNull();
  });
});

describe("ClassesPage——关联 / 解除账号", () => {
  it("关联账号的下拉只列未关联的学生账号；选中后 PUT {userId}，成功后关框、Toast", async () => {
    on("PUT", "/api/classes/c-2/students/s-2/account", () =>
      jsonResponse({ ...C2_STUDENTS[2]!, account: { userId: "u-4", displayName: "钱思远的账号" } }),
    );
    await renderPage("/classes?class=c-2");
    await waitFor(() => rosterNames().length === 3, "名单加载");

    await clickEl(row("s-2").querySelector("[data-link-account]"));
    const dialog = dialogByTitle("关联学生账号");
    expect(dialog.textContent).toContain("钱思远");
    await waitFor(() => dialog.querySelector('button[aria-haspopup="listbox"]:not([disabled])') !== null, "账号加载");
    expect(await readOptions("学生账号", dialog)).toEqual(["钱思远的账号", "郑雨桐的账号"]); // 按姓名拼音排
    expect((dialog.querySelector("[data-link-account-submit]") as HTMLButtonElement).disabled).toBe(true);

    await pickOption("学生账号", "钱思远的账号", dialog);
    await clickEl(dialog.querySelector("[data-link-account-submit]"));
    await waitFor(() => queryDialog("关联学生账号") === null, "对话框关闭");
    expect(callsTo("PUT", "/api/classes/c-2/students/s-2/account")[0]!.body).toEqual({ userId: "u-4" });
    expect(toastText()).toContain("已给 钱思远 关联账号");
  });

  it("R30：关联 404 给「你不任教的班级」提示；409 student_account_linked 给「已关联另一名学生」", async () => {
    let reply = problem(404, "not_found");
    on("PUT", "/api/classes/c-2/students/s-2/account", () => reply);
    await renderPage("/classes?class=c-2");
    await waitFor(() => rosterNames().length === 3, "名单加载");

    await clickEl(row("s-2").querySelector("[data-link-account]"));
    const dialog = dialogByTitle("关联学生账号");
    await waitFor(() => dialog.querySelector('button[aria-haspopup="listbox"]:not([disabled])') !== null, "账号加载");
    await pickOption("学生账号", "郑雨桐的账号", dialog);
    await clickEl(dialog.querySelector("[data-link-account-submit]"));
    await waitFor(() => dialog.querySelector('[role="alert"]') !== null, "404 提示");
    expect(dialog.querySelector('[role="alert"]')!.textContent).toContain("你不任教的班级");

    reply = problem(409, "student_account_linked");
    await clickEl(dialog.querySelector("[data-link-account-submit]"));
    await waitFor(() => dialog.querySelector('[role="alert"]')?.textContent?.includes("另一名学生") === true, "409 提示");
    expect(dialog.textContent).not.toContain(SERVER_DETAIL);
  });

  it("解除关联先走确认对话框，确认后 PUT {userId: null}", async () => {
    on("PUT", "/api/classes/c-2/students/s-1/account", () => jsonResponse({ ...C2_STUDENTS[1]!, account: null }));
    await renderPage("/classes?class=c-2");
    await waitFor(() => rosterNames().length === 3, "名单加载");

    await clickEl(row("s-1").querySelector("[data-unlink-account]"));
    await flushMotion();
    expect(dialogByTitle("解除账号关联").textContent).toContain("赵子涵的账号");
    await confirmIn("解除账号关联");
    await waitFor(() => callsTo("PUT", "/api/classes/c-2/students/s-1/account").length === 1, "PUT 发出");
    expect(callsTo("PUT", "/api/classes/c-2/students/s-1/account")[0]!.body).toEqual({ userId: null });
  });
});

describe("ClassesPage——移出班级", () => {
  it("点「移出班级」弹 09c 确认框（不是原生 confirm）：取消不发请求；确认后 DELETE、重取名单、Toast", async () => {
    const nativeConfirm = vi.fn(() => true);
    vi.stubGlobal("confirm", nativeConfirm);
    on("DELETE", "/api/classes/c-2/students/s-3", () => noContent());
    await renderPage("/classes?class=c-2");
    await waitFor(() => rosterNames().length === 3, "名单加载");

    await clickEl(row("s-3").querySelector("[data-remove-student]"));
    await flushMotion();
    const dialog = dialogByTitle("移出班级");
    expect(dialog.getAttribute("role")).toBe("alertdialog");
    expect(dialog.textContent).toContain("郑雨桐");
    expect(dialog.textContent).toContain("七年级(2)班");
    await cancelIn("移出班级");
    expect(callsTo("DELETE", "/api/classes/c-2/students/s-3")).toHaveLength(0);

    const detailCallsBefore = callsTo("GET", "/api/classes/c-2").length;
    await clickEl(row("s-3").querySelector("[data-remove-student]"));
    await flushMotion();
    await confirmIn("移出班级");
    await waitFor(() => callsTo("DELETE", "/api/classes/c-2/students/s-3").length === 1, "DELETE 发出");
    await waitFor(() => callsTo("GET", "/api/classes/c-2").length > detailCallsBefore, "名单重取");
    expect(toastText()).toContain("已把 郑雨桐 移出 七年级(2)班");
    expect(nativeConfirm).not.toHaveBeenCalled();
  });

  it("移出失败（404）：错误留在名单上方的行内提示，不进 Toast", async () => {
    on("DELETE", "/api/classes/c-2/students/s-3", () => problem(404, "not_found"));
    await renderPage("/classes?class=c-2");
    await waitFor(() => rosterNames().length === 3, "名单加载");

    await clickEl(row("s-3").querySelector("[data-remove-student]"));
    await flushMotion();
    await confirmIn("移出班级");
    await waitFor(() => q(".roster-error") !== null, "行内错误");
    expect(q(".roster-error")?.textContent).toContain("已经不在本班");
    expect(toastText()).not.toContain("已把");
  });
});

describe("ClassesPage——归档", () => {
  it("「已归档」页签只列归档班级，并写进地址栏；切回「在教」清掉 view", async () => {
    await renderPage();
    await clickEl(q('[data-class-view="archived"]'));
    expect(params().get("view")).toBe("archived");
    expect(classButtons().map((button) => button.querySelector("b")?.textContent)).toEqual(["六年级(3)班"]);
    expect(q(".roster-title h2")?.textContent).toBe("六年级(3)班");
    expect(q("[data-archive-toggle]")?.textContent).toBe("恢复为在教");

    await clickEl(q('[data-class-view="active"]'));
    expect(params().get("view")).toBeNull();
    expect(classButtons()).toHaveLength(2);
  });

  it("已归档的班级只读：没有「添加学生」、关联 / 解除、移出与「操作」列，只有「恢复为在教」和一句说明", async () => {
    on("GET", "/api/classes/c-old", () => jsonResponse(detail(C_OLD, C2_STUDENTS)));
    await renderPage("/classes?view=archived&class=c-old");
    await waitFor(() => rosterNames().length === 3, "归档班名单加载");

    const panel = q('[data-roster-class="c-old"]')!;
    expect(panel.querySelector("[data-roster-readonly]")?.textContent).toBe("已归档的班级只读，恢复后才能改名单");
    // 除筛选下拉外只剩一个操作按钮
    expect([...panel.querySelectorAll("button:not([aria-haspopup])")].map((button) => button.textContent?.trim())).toEqual(["恢复为在教"]);
    expect(panel.querySelector("[data-link-account], [data-unlink-account], [data-remove-student]")).toBeNull();
    expect([...panel.querySelectorAll("th")].map((th) => th.textContent)).toEqual(["学号", "姓名", "座号", "账号"]);
    // 账号状态仍然显示
    expect(row("s-1").textContent).toContain("赵子涵的账号");
  });

  it("「恢复为在教」不需确认，直接 PATCH {archived: false}，切回在教视图后名单恢复可编辑", async () => {
    on("GET", "/api/classes/c-old", () => jsonResponse(detail(C_OLD, C2_STUDENTS)));
    on("PATCH", "/api/classes/c-old", () => jsonResponse({ ...C_OLD, archived: false }));
    await renderPage("/classes?view=archived&class=c-old");
    await waitFor(() => rosterNames().length === 3, "归档班名单加载");

    on("GET", "/api/classes", () => jsonResponse([C1, C2, { ...C_OLD, archived: false }]));
    on("GET", "/api/classes/c-old", () => jsonResponse(detail({ ...C_OLD, archived: false }, C2_STUDENTS)));
    await clickEl(q("[data-archive-toggle]"));
    await waitFor(() => callsTo("PATCH", "/api/classes/c-old").length === 1, "PATCH 发出");
    expect(callsTo("PATCH", "/api/classes/c-old")[0]!.body).toEqual({ archived: false });
    await waitFor(() => params().get("view") === null && q("[data-remove-student]") !== null, "恢复为可编辑");
    expect(q("[data-roster-readonly]")).toBeNull();
    expect(buttonIn(q(".roster-actions")!, "添加学生")).toBeTruthy();
  });

  it("「归档班级」先确认，再 PATCH {archived: true}；成功后切到已归档视图并保持选中", async () => {
    on("PATCH", "/api/classes/c-2", () => jsonResponse({ ...C2, archived: true }));
    await renderPage("/classes?class=c-2");
    await waitFor(() => rosterNames().length === 3, "名单加载");

    await clickEl(q("[data-archive-toggle]"));
    await flushMotion();
    on("GET", "/api/classes", () => jsonResponse([C1, { ...C2, archived: true }, C_OLD]));
    await confirmIn("归档班级");
    await waitFor(() => callsTo("PATCH", "/api/classes/c-2").length === 1, "PATCH 发出");
    expect(callsTo("PATCH", "/api/classes/c-2")[0]!.body).toEqual({ archived: true });
    await waitFor(() => params().get("view") === "archived", "切到已归档");
    expect(params().get("class")).toBe("c-2");
    await waitFor(() => classButtons().length === 2, "归档列表重取");
    expect(q('.class-item[data-class-id="c-2"]')?.getAttribute("aria-current")).toBe("true");
  });

  it("没有任何班级：左栏与右栏都是空状态，左栏给「新建班级」入口", async () => {
    stubBasics([]);
    await renderPage();
    expect(q(".class-list-empty")?.textContent).toContain("还没有任教的班级");
    expect(q(".roster-empty")?.textContent).toContain("先新建一个班级");
    await clickEl(buttonIn(q(".class-list-empty")!, "新建班级"));
    expect(queryDialog("新建班级")).not.toBeNull();
  });
});
