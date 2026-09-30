// @vitest-environment happy-dom
/**
 * 公共题库页：待采纳池（筛选接线、来源学校、选择上限、采纳结果汇总与失败原因）、公共题库（状态、引用数、
 * 下架确认文案、重新上架、无删除）、修正面板（只发改动字段）。取数钩子整体换成可控假体，组件用真 @jianti/ui。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type * as ApiClient from "@jianti/api-client";
import { ApiError, type PublicQuestion, type SchoolPoolItem } from "@jianti/api-client";
import { $body, clickEl, createUiMount, dialogByTitle, flushMotion, pickOption, queryDialog, typeValue, type UiMounted } from "@jianti/ui/test-utils";

const h = vi.hoisted(() => ({
  useSchoolQuestionPool: vi.fn(),
  usePlatformTenantOptions: vi.fn(),
  useAdoptPublicQuestions: vi.fn(),
  usePublicQuestions: vi.fn(),
  usePublicQuestion: vi.fn(),
  useSchoolQuestionDetail: vi.fn(),
  useUpdatePublicQuestion: vi.fn(),
  useTakedownPublicQuestion: vi.fn(),
  useRepublishPublicQuestion: vi.fn(),
}));

vi.mock("@jianti/api-client", async (importOriginal) => {
  const actual = await importOriginal<typeof ApiClient>();
  return { ...actual, ...h };
});

import PublicBankPage from "./PublicBankPage";

function pool(patch: Partial<SchoolPoolItem> = {}): SchoolPoolItem {
  return {
    id: "s-1",
    tenantId: "t-1",
    tenantName: "实验中学",
    number: "3",
    type: "single",
    stemPreview: "下列函数中，是一次函数的是",
    answerStatus: "verified",
    subject: "数学",
    grade: "八年级",
    sharedAt: "2026-09-20T02:05:00Z",
    adoptedQuestionId: null,
    ...patch,
  } as SchoolPoolItem;
}

function publicQuestion(patch: Partial<PublicQuestion> = {}): PublicQuestion {
  return {
    id: "p-1",
    documentId: "d-1",
    number: "3",
    type: "single",
    stemPreview: "公共题干一",
    status: "public",
    subject: "数学",
    grade: "八年级",
    paperItemCount: 4,
    assignmentItemCount: 2,
    adoptedAt: "2026-09-21T00:00:00Z",
    adoptedFromId: "s-1",
    adoptedFromTenantId: "t-1",
    adoptedFromTenantName: "实验中学",
    updatedAt: "2026-09-21T00:00:00Z",
    tags: [{ id: "g-1", name: "一次函数", source: "manual" }],
    ...patch,
  } as PublicQuestion;
}

let mounted: UiMounted;
let adopt: { mutateAsync: ReturnType<typeof vi.fn>; isPending: boolean };
let takedown: { mutateAsync: ReturnType<typeof vi.fn>; isPending: boolean };
let republish: { mutateAsync: ReturnType<typeof vi.fn>; isPending: boolean };
let update: { mutateAsync: ReturnType<typeof vi.fn>; isPending: boolean };
const refetch = vi.fn();

function poolOf(items: SchoolPoolItem[]) {
  h.useSchoolQuestionPool.mockReturnValue({
    data: { items, pagination: { page: 1, pageSize: 20, total: items.length, pageCount: items.length ? 1 : 0 } },
    isPending: false,
    isError: false,
    isPlaceholderData: false,
    refetch,
  });
}

function libraryOf(items: PublicQuestion[]) {
  h.usePublicQuestions.mockReturnValue({
    data: { items, pagination: { page: 1, pageSize: 20, total: items.length, pageCount: items.length ? 1 : 0 } },
    isPending: false,
    isError: false,
    isPlaceholderData: false,
    refetch,
  });
}

const lastPoolQuery = () => h.useSchoolQuestionPool.mock.calls.at(-1)![0] as Record<string, unknown>;

function buttonByText(root: ParentNode, text: string): HTMLButtonElement {
  const hit = [...root.querySelectorAll<HTMLButtonElement>("button")].find((button) => button.textContent?.trim() === text);
  if (!hit) throw new Error(`找不到按钮「${text}」`);
  return hit;
}

async function openLibraryTab() {
  await clickEl([...mounted.container.querySelectorAll<HTMLElement>('[role="tab"]')].find((tab) => tab.textContent?.includes("公共题库")));
  await flushMotion();
}

beforeEach(() => {
  mounted = createUiMount();
  adopt = { mutateAsync: vi.fn(), isPending: false };
  takedown = { mutateAsync: vi.fn().mockResolvedValue({ changed: true, id: "p-1", status: "taken_down" }), isPending: false };
  republish = { mutateAsync: vi.fn().mockResolvedValue({ changed: true, id: "p-2", status: "public" }), isPending: false };
  update = { mutateAsync: vi.fn().mockResolvedValue({}), isPending: false };
  h.useAdoptPublicQuestions.mockReturnValue(adopt);
  h.useTakedownPublicQuestion.mockReturnValue(takedown);
  h.useRepublishPublicQuestion.mockReturnValue(republish);
  h.useUpdatePublicQuestion.mockReturnValue(update);
  h.usePlatformTenantOptions.mockReturnValue({
    data: [
      { id: "t-1", name: "实验中学", status: "active" },
      { id: "t-2", name: "育才小学", status: "active" },
    ],
  });
  h.usePublicQuestion.mockReturnValue({ data: undefined, isPending: false, isError: false, refetch: vi.fn() });
  h.useSchoolQuestionDetail.mockReturnValue({ data: undefined, isPending: false, isError: false, refetch: vi.fn() });
  poolOf([pool(), pool({ id: "s-2", number: "5", tenantId: "t-2", tenantName: "育才小学", stemPreview: "解方程", type: "answer" }), pool({ id: "s-3", number: "7", stemPreview: "已采纳的一题", adoptedQuestionId: "p-9" })]);
  libraryOf([publicQuestion(), publicQuestion({ id: "p-2", number: "9", stemPreview: "被下架的题", status: "taken_down", paperItemCount: 0, assignmentItemCount: 0 })]);
});

afterEach(async () => {
  await mounted.unmount();
  document.body.innerHTML = "";
  vi.clearAllMocks();
});

describe("PublicBankPage 待采纳池", () => {
  it("显示来源学校、题型与已采纳状态；已采纳的行没有选择框；默认只看未采纳", async () => {
    await mounted.render(<PublicBankPage />);
    const text = mounted.container.textContent ?? "";
    expect(text).toContain("实验中学");
    expect(text).toContain("育才小学");
    expect(text).toContain("已采纳");
    expect(mounted.container.querySelector('button[aria-label="选择 实验中学 第 3 题"]')).not.toBeNull();
    expect(mounted.container.querySelector('button[aria-label="选择 实验中学 第 7 题"]')).toBeNull();
    expect(lastPoolQuery()).toEqual({ page: 1, pageSize: 20, adopted: false });
  });

  it("筛选接线：学校 / 学科 / 学段 / 采纳状态 / 关键词都进入查询，翻页归 1", async () => {
    await mounted.render(<PublicBankPage />);
    await pickOption("按学校筛选", "育才小学");
    expect(lastPoolQuery()).toMatchObject({ page: 1, tenantId: "t-2" });
    await pickOption("按学科筛选", "数学");
    await pickOption("按学段筛选", "初中");
    await pickOption("按采纳状态筛选", "全部");
    const input = mounted.container.querySelector<HTMLInputElement>('input[aria-label="搜索待采纳题"]')!;
    await typeValue(input, " 函数 ");
    await clickEl(buttonByText(mounted.container, "搜索"));
    expect(lastPoolQuery()).toEqual({ page: 1, pageSize: 20, tenantId: "t-2", subject: "数学", stage: "middle", q: "函数" });
  });

  it("采纳：请求体带选中的 id；结果汇总成功 / 已采纳 / 失败，失败行写中文原因，失败的仍保持选中", async () => {
    adopt.mutateAsync.mockResolvedValue({
      adopted: 1,
      alreadyAdopted: 0,
      failed: 1,
      results: [
        { sourceQuestionId: "s-1", publicQuestionId: "p-1", status: "adopted" },
        { sourceQuestionId: "s-2", publicQuestionId: null, status: "failed", errorCode: "adopt_asset_missing", errorMessage: "x" },
      ],
    });
    await mounted.render(<PublicBankPage />);
    await clickEl(mounted.container.querySelector('button[aria-label="选择 实验中学 第 3 题"]'));
    await clickEl(mounted.container.querySelector('button[aria-label="选择 育才小学 第 5 题"]'));
    expect(mounted.container.querySelector("[data-adopt-count-label]")?.textContent).toContain("已选 2 道");
    await clickEl(mounted.container.querySelector("[data-adopt-submit]"));
    await flushMotion();
    expect(adopt.mutateAsync).toHaveBeenCalledWith({ questionIds: ["s-1", "s-2"] });
    const report = mounted.container.querySelector("[data-adopt-report]")!;
    expect(report.textContent).toContain("成功采纳 1 道");
    expect(report.querySelector('[data-adopt-count="adopted"]')?.textContent).toContain("1");
    expect(report.querySelector('[data-adopt-count="already"]')?.textContent).toContain("0");
    expect(report.querySelector('[data-adopt-count="failed"]')?.textContent).toContain("1");
    const failure = report.querySelector('[data-adopt-failure="s-2"]')!;
    expect(failure.textContent).toContain("育才小学 · 第 5 题");
    expect(failure.textContent).toContain("配图文件缺失");
    expect(mounted.container.querySelector("[data-adopt-count-label]")?.textContent).toContain("已选 1 道");
  });

  it("失败原因码逐个映射成中文，未知码带出码本身", async () => {
    const { describeAdoptFailure } = await import("./publicBankModel");
    expect(describeAdoptFailure("not_found")).toContain("不在校本共享池");
    expect(describeAdoptFailure("question_not_in_bank")).toContain("没有审核入库");
    expect(describeAdoptFailure("adopt_asset_missing")).toContain("配图");
    expect(describeAdoptFailure("weird")).toContain("weird");
    expect(describeAdoptFailure(null)).toContain("采纳失败");
  });

  it("整次请求失败（网络）给出提示，不显示汇总", async () => {
    adopt.mutateAsync.mockRejectedValue(new TypeError("net"));
    await mounted.render(<PublicBankPage />);
    await clickEl(mounted.container.querySelector('button[aria-label="选择 实验中学 第 3 题"]'));
    await clickEl(mounted.container.querySelector("[data-adopt-submit]"));
    await flushMotion();
    expect(mounted.container.textContent).toContain("网络异常");
    expect(mounted.container.querySelector("[data-adopt-report]")).toBeNull();
  });

  it("一次最多选 50 道：到上限后其余选择框禁用", async () => {
    const many = Array.from({ length: 51 }, (_, index) => pool({ id: `m-${index}`, number: String(index + 1) }));
    poolOf(many);
    await mounted.render(<PublicBankPage />);
    await clickEl(mounted.container.querySelector('button[aria-label="选择本页全部待采纳题"]'));
    expect(mounted.container.querySelector("[data-adopt-count-label]")?.textContent).toContain("已选 50 道（一次最多 50 道）");
    expect(mounted.container.querySelector<HTMLButtonElement>('button[aria-label="选择 实验中学 第 51 题"]')?.disabled).toBe(true);
  });

  it("空状态：没有待采纳的题", async () => {
    poolOf([]);
    await mounted.render(<PublicBankPage />);
    expect(mounted.container.textContent).toContain("没有待采纳的校本共享题");
  });
});

describe("PublicBankPage 公共题库", () => {
  it("列出状态与引用数；不出现来源学校；没有删除按钮，并说明只能下架", async () => {
    await mounted.render(<PublicBankPage />);
    await openLibraryTab();
    const text = mounted.container.textContent ?? "";
    expect(text).toContain("公共题干一");
    expect(mounted.container.querySelector('[data-refs="p-1"]')?.textContent).toBe("试卷 4 · 作业 2");
    expect(text).toContain("已下架");
    expect(text).not.toContain("实验中学");
    expect([...mounted.container.querySelectorAll("button")].some((button) => button.textContent?.includes("删除"))).toBe(false);
    expect(mounted.container.querySelector("[data-no-delete-note]")?.textContent).toContain("不能删除，只能下架");
    expect(h.usePublicQuestions.mock.calls.at(-1)![0]).toEqual({ page: 1, pageSize: 20, status: "public" });
  });

  it("切换到「已下架」按状态查询", async () => {
    await mounted.render(<PublicBankPage />);
    await openLibraryTab();
    await pickOption("按状态筛选", "已下架");
    expect(h.usePublicQuestions.mock.calls.at(-1)![0]).toMatchObject({ status: "taken_down", page: 1 });
  });

  it("下架先确认（新试卷不能选用；已引用的仍可查看打印），取消不发请求", async () => {
    await mounted.render(<PublicBankPage />);
    await openLibraryTab();
    await clickEl(mounted.container.querySelector('[data-takedown="p-1"]'));
    await flushMotion();
    const dialog = dialogByTitle("下架这道公共题");
    expect(dialog.textContent).toContain("下架后新试卷不能再选用；已被试卷或作业引用的仍可正常查看和打印");
    await clickEl(dialog.querySelector("[data-dialog-cancel]"));
    await flushMotion();
    expect(takedown.mutateAsync).not.toHaveBeenCalled();
    await clickEl(mounted.container.querySelector('[data-takedown="p-1"]'));
    await flushMotion();
    await clickEl(dialogByTitle("下架这道公共题").querySelector("[data-dialog-confirm]"));
    await flushMotion();
    expect(takedown.mutateAsync).toHaveBeenCalledWith("p-1");
  });

  it("重新上架直接生效，不弹确认", async () => {
    await mounted.render(<PublicBankPage />);
    await openLibraryTab();
    await clickEl(mounted.container.querySelector('[data-republish="p-2"]'));
    await flushMotion();
    expect(queryDialog("上架")).toBeNull();
    expect(republish.mutateAsync).toHaveBeenCalledWith("p-2");
  });

  it("下架失败按错误码提示", async () => {
    takedown.mutateAsync.mockRejectedValue(new ApiError("not_found", 404, "x", {}));
    await mounted.render(<PublicBankPage />);
    await openLibraryTab();
    await clickEl(mounted.container.querySelector('[data-takedown="p-1"]'));
    await flushMotion();
    await clickEl(dialogByTitle("下架这道公共题").querySelector("[data-dialog-confirm]"));
    await flushMotion();
    expect(mounted.container.textContent).toContain("这道公共题已不存在");
  });
});

describe("PublicBankPage 修正面板", () => {
  const detail = {
    id: "p-1",
    number: "3",
    type: "single",
    stem: "原题干",
    answer: "B",
    analysis: "原解析",
    score: 4,
    subject: "数学",
    grade: "八年级",
    publicStatus: "public",
    paperItemCount: 4,
    assignmentItemCount: 2,
    options: [
      { key: "A", content: "y=2" },
      { key: "B", content: "y=2x+1" },
    ],
    tags: [{ id: "g-1", name: "一次函数", source: "manual" }],
    assets: [],
    trace: { steps: [], references: { papers: [], assignments: [], totalPapers: 0, totalAssignments: 0 } },
  };

  beforeEach(() => {
    h.usePublicQuestion.mockImplementation((id: string | null) => ({ data: id ? { ...detail, id } : undefined, isPending: false, isError: false, refetch: vi.fn() }));
  });

  async function open() {
    await mounted.render(<PublicBankPage />);
    await openLibraryTab();
    await clickEl(mounted.container.querySelector('[data-open-public="p-1"]'));
    await flushMotion();
  }

  it("显示引用数与「不能删除」说明；未改动时保存键禁用", async () => {
    await open();
    const sheet = $body('[data-public-detail="p-1"]')!;
    expect(sheet.querySelector("[data-public-refs]")?.textContent).toContain("被 4 份试卷、2 个作业引用");
    expect(sheet.textContent).toContain("不能删除，只能下架");
    expect(document.querySelector<HTMLButtonElement>("[data-public-save]")?.disabled).toBe(true);
  });

  it("只发改动过的字段（题干 + 标签），标签按名整集提交", async () => {
    await open();
    await typeValue(document.querySelector('textarea[aria-label="题干"]'), "改后的题干");
    await typeValue(document.querySelector('input[aria-label="标签"]'), "一次函数、图像");
    await clickEl(document.querySelector("[data-public-save]"));
    await flushMotion();
    expect(update.mutateAsync).toHaveBeenCalledWith({ id: "p-1", body: { stem: "改后的题干", tags: ["一次函数", "图像"] } });
  });

  it("题干清空时本地拦截，不发请求", async () => {
    await open();
    await typeValue(document.querySelector('textarea[aria-label="题干"]'), "   ");
    await clickEl(document.querySelector("[data-public-save]"));
    await flushMotion();
    expect(update.mutateAsync).not.toHaveBeenCalled();
    expect(document.querySelector("[data-public-error]")?.textContent).toContain("题干不能为空");
  });

  it("面板里可以下架（走同一确认）", async () => {
    await open();
    await clickEl(document.querySelector("[data-public-takedown]"));
    await flushMotion();
    expect(queryDialog("下架这道公共题")).not.toBeNull();
  });
});
