// @vitest-environment happy-dom
/**
 * `/assignments` 作业列表（docs/plan/13 Task 14）：状态分组、计数口径（R31：待复核只认 toReview）、待复核红圈、
 * 作业码复制、关闭 / 重新开放的确认对话框（09c ConfirmDialog，不用原生 confirm），关闭后不做反向限制（R13）。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { QueryClient } from "@tanstack/react-query";
import { createQueryClient } from "@jianti/api-client";
import { cancelIn, clickEl, confirmIn, createUiMount, dialogByTitle, queryDialog, type UiMounted } from "@jianti/ui/test-utils";

import { AssignmentsPage } from "./AssignmentsPage";
import {
  Harness,
  buttonIn,
  callsTo,
  installFetch,
  jsonResponse,
  makeAssignment,
  on,
  problem,
  waitFor,
} from "./assignmentTestKit";

let mounted: UiMounted;
let client: QueryClient;

const ACTIVE = makeAssignment({
  id: "a-1",
  title: "方程与不等式周测",
  code: "7KQ2M9XA",
  answerMode: "both",
  dueAt: "2026-10-08T10:30:00Z",
  classes: [
    { id: "c-1", name: "初二(3)班" },
    { id: "c-2", name: "初二(5)班" },
  ],
  // 已交 = 批改中 2 + 待复核 3 + 已复核 4 + 已发布 1 = 10；应交再加未开始 5、作答中 1 = 16。
  counts: { assigned: 5, inProgress: 1, grading: 2, toReview: 3, reviewed: 4, published: 1 },
});
// R31：全客观题的卷交卷后直接是 reviewed，toReview = 0——不应出现红圈。
const OBJECTIVE_ONLY = makeAssignment({
  id: "a-2",
  title: "选择题小测",
  code: "HJKL2345",
  counts: { assigned: 0, inProgress: 0, grading: 0, toReview: 0, reviewed: 30, published: 0 },
});
const CLOSED = makeAssignment({
  id: "a-3",
  title: "开学摸底",
  code: "MNPQ6789",
  status: "closed",
  answerMode: "photo",
  counts: { assigned: 0, inProgress: 0, grading: 0, toReview: 2, reviewed: 5, published: 20 },
});

function page(items = [ACTIVE, OBJECTIVE_ONLY, CLOSED]) {
  return { items, pagination: { page: 1, pageSize: 100, total: items.length, pageCount: items.length ? 1 : 0 } };
}

const q = <T extends Element = HTMLElement>(selector: string) => mounted.container.querySelector<T>(selector);
const group = (title: string) =>
  [...mounted.container.querySelectorAll<HTMLElement>(".assignment-group")].find(
    (section) => section.querySelector(".assignment-group-title")?.firstChild?.textContent === title,
  );
const row = (id: string) => q(`.assignment-row[data-assignment-id="${id}"]`)!;
const cells = (id: string) => [...row(id).querySelectorAll("td")].map((cell) => cell.textContent);

async function renderPage(): Promise<void> {
  await mounted.render(
    <Harness client={client} entry="/assignments" path="/assignments">
      <AssignmentsPage />
    </Harness>,
  );
  await waitFor(() => q(".assignment-row, .assignments-empty, .assignments-error") !== null, "列表挂载");
}

beforeEach(() => {
  mounted = createUiMount();
  client = createQueryClient();
  installFetch();
  on("GET", "/api/assignments", () => jsonResponse(page()));
});

afterEach(async () => {
  await mounted.unmount();
  client.clear();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("AssignmentsPage", () => {
  it("页头「作业批改」+ 摘要；按状态分成进行中 / 已关闭两组；文案不出现「AI」", async () => {
    await renderPage();
    expect(q("h1")?.textContent).toBe("作业批改");
    expect(q(".assignments-summary")?.textContent).toBe("2 份进行中5 份待复核1 份已关闭");
    expect(q(".assignments-summary .pip.attention")?.textContent).toBe("5 份待复核");
    expect([...group("进行中")!.querySelectorAll(".assignment-row")].map((r) => r.getAttribute("data-assignment-id"))).toEqual([
      "a-1",
      "a-2",
    ]);
    expect([...group("已关闭")!.querySelectorAll(".assignment-row")].map((r) => r.getAttribute("data-assignment-id"))).toEqual([
      "a-3",
    ]);
    expect(callsTo("GET", "/api/assignments")[0]!.url.searchParams.get("pageSize")).toBe("100");
    expect(mounted.container.textContent).not.toMatch(/AI/);
  });

  it("列：标题、班级、作答方式、截止、作业码、提交（已交 / 应交）、待复核、操作", async () => {
    await renderPage();
    const [title, classes, mode, due, code, submitted, toReview] = cells("a-1");
    expect(title).toBe("方程与不等式周测");
    expect(classes).toBe("初二(3)班、初二(5)班");
    expect(mode).toBe("在线 + 拍照");
    const local = new Date("2026-10-08T10:30:00Z");
    expect(due).toContain(`10月8日 ${String(local.getHours()).padStart(2, "0")}:30`);
    expect(code).toContain("7KQ2M9XA");
    expect(submitted).toBe("10 / 16");
    expect(toReview).toBe("3");
    expect(cells("a-2")[3]).toBe("不限");
    expect(row("a-1").querySelector<HTMLAnchorElement>(".assignment-open")?.getAttribute("href")).toBe("/assignments/a-1");
  });

  it("待复核 > 0 用朱红红圈（需要老师处理）；全客观题交卷直接 reviewed 的作业（R31）待复核是 0、没有红圈", async () => {
    await renderPage();
    const badge = row("a-1").querySelector(".assignment-review-count")!;
    expect(badge.classList.contains("is-attention")).toBe(true);
    expect(badge.getAttribute("aria-label")).toBe("待复核 3 份");
    const zero = row("a-2").querySelector(".assignment-review-count")!;
    expect(zero.classList.contains("is-attention")).toBe(false);
    expect(zero.textContent).toBe("0");
    expect(cells("a-2")[5]).toBe("30 / 30");
    expect(mounted.container.querySelectorAll(".is-attention")).toHaveLength(2); // a-1 与关闭的 a-3
  });

  it("作业码可复制，结果走 Toast", async () => {
    const writeText = vi.fn(async () => undefined);
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    await renderPage();
    await clickEl(row("a-1").querySelector('[aria-label="复制作业码 7KQ2M9XA"]'));
    expect(writeText).toHaveBeenCalledWith("7KQ2M9XA");
    expect(document.body.querySelector(".ui-toasts")?.textContent).toContain("已复制作业码 7KQ2M9XA");
  });

  it("凭码领取开关：默认开；点一下 PUT join-code 关掉，Toast 说明已领到的学生不受影响", async () => {
    on("PUT", "/api/assignments/a-1/join-code", () => jsonResponse({ ...ACTIVE, joinCodeEnabled: false }));
    await renderPage();
    const toggle = row("a-1").querySelector<HTMLButtonElement>("[data-join-toggle]");
    expect(toggle?.getAttribute("aria-checked")).toBe("true");
    await clickEl(toggle);
    await waitFor(() => callsTo("PUT", "/api/assignments/a-1/join-code").length === 1, "PUT join-code");
    expect(callsTo("PUT", "/api/assignments/a-1/join-code")[0]?.body).toEqual({ enabled: false });
    expect(document.body.querySelector(".ui-toasts")?.textContent).toContain("已领到的学生不受影响");
  });

  it("关闭走确认对话框：取消不发请求；确认后 POST close、列表重新请求、Toast", async () => {
    on("POST", "/api/assignments/a-1/close", () => jsonResponse({ ...ACTIVE, status: "closed" }));
    await renderPage();

    await clickEl(buttonIn(row("a-1"), "关闭"));
    const confirm = dialogByTitle("关闭作业");
    expect(confirm.getAttribute("role")).toBe("alertdialog");
    expect(confirm.textContent).toContain("关闭「方程与不等式周测」？");
    expect(confirm.textContent).toContain("已复核的仍可以发布");
    await cancelIn("关闭作业");
    expect(queryDialog("关闭作业")).toBeNull();
    expect(callsTo("POST", "/api/assignments/a-1/close")).toHaveLength(0);

    on("GET", "/api/assignments", () => jsonResponse(page([OBJECTIVE_ONLY, { ...ACTIVE, status: "closed" }, CLOSED])));
    await clickEl(buttonIn(row("a-1"), "关闭"));
    await confirmIn("关闭作业");
    await waitFor(() => callsTo("GET", "/api/assignments").length === 2, "关闭后重新请求列表");
    await waitFor(() => group("已关闭")?.querySelector('[data-assignment-id="a-1"]') != null, "a-1 移到已关闭");
    expect(callsTo("POST", "/api/assignments/a-1/close")).toHaveLength(1);
    expect(document.body.querySelector(".ui-toasts")?.textContent).toContain("已关闭「方程与不等式周测」");
    expect(queryDialog("关闭作业")).toBeNull();
  });

  it("已关闭的作业：操作是「重新开放」，「进入批改」照常可用（R13 关闭后仍可发布，列表页不做反向限制）", async () => {
    on("POST", "/api/assignments/a-3/reopen", () => jsonResponse({ ...CLOSED, status: "active" }));
    await renderPage();
    const closedRow = row("a-3");
    expect(buttonIn(closedRow, "关闭")).toBeUndefined();
    const open = closedRow.querySelector<HTMLAnchorElement>(".assignment-open")!;
    expect(open.getAttribute("href")).toBe("/assignments/a-3");
    expect(open.getAttribute("aria-disabled")).toBeNull();

    await clickEl(buttonIn(closedRow, "重新开放"));
    expect(dialogByTitle("重新开放作业").textContent).toContain("重新开放「开学摸底」？");
    await confirmIn("重新开放作业");
    await waitFor(() => callsTo("POST", "/api/assignments/a-3/reopen").length === 1, "POST reopen");
  });

  it("关闭失败：错误留在确认对话框里（按 code 给文案）", async () => {
    on("POST", "/api/assignments/a-1/close", () => problem(404, "not_found"));
    await renderPage();
    await clickEl(buttonIn(row("a-1"), "关闭"));
    await clickEl(dialogByTitle("关闭作业").querySelector("[data-dialog-confirm]"));
    await waitFor(() => dialogByTitle("关闭作业").querySelector('[role="alert"]') !== null, "错误提示");
    expect(dialogByTitle("关闭作业").querySelector('[role="alert"]')?.textContent).toBe(
      "作业或所选班级不存在，或你已不再任教该班级，请刷新后重试",
    );
  });

  it("没有作业：EmptyState + 去卷库", async () => {
    on("GET", "/api/assignments", () => jsonResponse(page([])));
    await renderPage();
    expect(q(".assignments-empty")?.textContent).toContain("还没有布置过作业");
    expect(q<HTMLAnchorElement>(".assignments-empty a")?.getAttribute("href")).toBe("/papers");
    expect(q(".assignment-group")).toBeNull();
  });
});
