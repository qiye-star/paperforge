// @vitest-environment happy-dom
/**
 * 14 G1：公共题库页的两个详情面板——待采纳题（点行 / 回车打开、来源追溯、面板内采纳）与公共题（来源追溯、被引用清单）。
 * 取数钩子换成可控假体，组件用真 @jianti/ui。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type * as ApiClient from "@jianti/api-client";
import type { PublicQuestion, SchoolPoolItem } from "@jianti/api-client";
import { $body, clickEl, createUiMount, flushMotion, keyOn, type UiMounted } from "@jianti/ui/test-utils";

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
    tags: [],
    ...patch,
  } as PublicQuestion;
}

const EMPTY_REFS = { papers: [], assignments: [], totalPapers: 0, totalAssignments: 0 };

const TRACE_STEPS = [
  { key: "source_school", title: "来源学校", at: null, actor: null, detail: { schoolName: "实验中学" } },
  {
    key: "uploaded",
    title: "上传原卷",
    at: "2026-09-01T02:00:00Z",
    actor: "李老师",
    detail: { documentName: "八年级期中卷", sectionName: "选择题", questionNumber: "3", pageNumber: 2 },
  },
  { key: "shared", title: "共享到校本库", at: "2026-09-10T02:00:00Z", actor: "李老师", detail: {} },
];

const POOL_DETAIL = {
  id: "s-1",
  tenantId: "t-1",
  tenantName: "实验中学",
  number: "3",
  type: "single",
  stem: "下列函数中，是一次函数的是",
  answer: "B",
  analysis: "一次函数形如 y=kx+b",
  score: 4,
  subject: "数学",
  grade: "八年级",
  adoptedQuestionId: null,
  answerStatus: "verified",
  options: [
    { key: "A", content: "y=2" },
    { key: "B", content: "y=2x+1" },
  ],
  tags: [],
  assets: [{ id: "a-1", label: "图一", imageUrl: "https://img.example/a.png" }],
  trace: { steps: TRACE_STEPS, references: EMPTY_REFS },
};

let mounted: UiMounted;
let adopt: { mutateAsync: ReturnType<typeof vi.fn>; isPending: boolean };

function poolOf(items: SchoolPoolItem[]) {
  h.useSchoolQuestionPool.mockReturnValue({
    data: { items, pagination: { page: 1, pageSize: 20, total: items.length, pageCount: items.length ? 1 : 0 } },
    isPending: false,
    isError: false,
    isPlaceholderData: false,
    refetch: vi.fn(),
  });
}

function libraryOf(items: PublicQuestion[]) {
  h.usePublicQuestions.mockReturnValue({
    data: { items, pagination: { page: 1, pageSize: 20, total: items.length, pageCount: items.length ? 1 : 0 } },
    isPending: false,
    isError: false,
    isPlaceholderData: false,
    refetch: vi.fn(),
  });
}

function poolDetailOf(patch: Record<string, unknown> = {}) {
  h.useSchoolQuestionDetail.mockImplementation((id: string | null) => ({
    data: id ? { ...POOL_DETAIL, id, ...patch } : undefined,
    isPending: false,
    isError: false,
    refetch: vi.fn(),
  }));
}

async function openLibraryTab() {
  await clickEl([...mounted.container.querySelectorAll<HTMLElement>('[role="tab"]')].find((tab) => tab.textContent?.includes("公共题库")));
  await flushMotion();
}

beforeEach(() => {
  mounted = createUiMount();
  adopt = { mutateAsync: vi.fn(), isPending: false };
  h.useAdoptPublicQuestions.mockReturnValue(adopt);
  h.useTakedownPublicQuestion.mockReturnValue({ mutateAsync: vi.fn(), isPending: false });
  h.useRepublishPublicQuestion.mockReturnValue({ mutateAsync: vi.fn(), isPending: false });
  h.useUpdatePublicQuestion.mockReturnValue({ mutateAsync: vi.fn(), isPending: false });
  h.usePlatformTenantOptions.mockReturnValue({ data: [{ id: "t-1", name: "实验中学", status: "active" }] });
  h.usePublicQuestion.mockReturnValue({ data: undefined, isPending: false, isError: false, refetch: vi.fn() });
  poolDetailOf();
  poolOf([pool()]);
  libraryOf([publicQuestion()]);
});

afterEach(async () => {
  await mounted.unmount();
  document.body.innerHTML = "";
  vi.clearAllMocks();
});

describe("待采纳题详情面板", () => {
  it("点行打开面板：题干 / 选项 / 答案 / 解析 / 题图，以及带学校名的来源追溯；列表行显示 sourceLabel", async () => {
    poolOf([pool({ sourceLabel: "八年级期中卷 · 第 3 题" })]);
    await mounted.render(<PublicBankPage />);
    expect(mounted.container.textContent).toContain("八年级期中卷 · 第 3 题");
    await clickEl(mounted.container.querySelector("tr.is-clickable"));
    await flushMotion();
    expect(h.useSchoolQuestionDetail).toHaveBeenLastCalledWith("s-1");
    const sheet = $body('[data-pool-detail="s-1"]')!;
    expect(sheet.textContent).toContain("下列函数中，是一次函数的是");
    expect(sheet.textContent).toContain("y=2x+1");
    expect(sheet.textContent).toContain("一次函数形如");
    expect(sheet.querySelector('img[alt="图一"]')).not.toBeNull();
    const trace = sheet.querySelector("[data-trace-section]")!;
    const steps = [...trace.querySelectorAll("li.ui-step")].map((node) => node.textContent ?? "");
    expect(steps).toHaveLength(3);
    expect(steps[0]).toContain("来源学校");
    expect(steps[0]).toContain("实验中学");
    expect(steps[1]).toContain("八年级期中卷");
    expect(steps[1]).toContain("上传人 李老师");
    expect(steps[1]).toContain("第 2 页");
    expect(trace.querySelector('li[aria-current="step"]')?.textContent).toContain("共享到校本库");
  });

  it("聚焦到行后按回车也能打开；点行里的选择框不会打开面板", async () => {
    await mounted.render(<PublicBankPage />);
    await clickEl(mounted.container.querySelector('button[aria-label="选择 实验中学 第 3 题"]'));
    await flushMotion();
    expect($body('[data-pool-detail="s-1"]')).toBeNull();

    const row = mounted.container.querySelector("tr.is-clickable") as HTMLElement;
    expect(row.getAttribute("tabindex")).toBe("0");
    await keyOn(row, "Enter");
    await flushMotion();
    expect($body('[data-pool-detail="s-1"]')).not.toBeNull();
  });

  it("面板里采纳：只发这一道题，成功后收起面板并出现结果汇总", async () => {
    adopt.mutateAsync.mockResolvedValue({
      adopted: 1,
      alreadyAdopted: 0,
      failed: 0,
      results: [{ sourceQuestionId: "s-1", publicQuestionId: "p-1", status: "adopted" }],
    });
    await mounted.render(<PublicBankPage />);
    await clickEl(mounted.container.querySelector("tr.is-clickable"));
    await flushMotion();
    await clickEl($body("[data-pool-adopt]"));
    await flushMotion();
    expect(adopt.mutateAsync).toHaveBeenCalledWith({ questionIds: ["s-1"] });
    expect($body('[data-pool-detail="s-1"]')).toBeNull();
    expect(mounted.container.querySelector("[data-adopt-report]")?.textContent).toContain("成功采纳 1 道");
  });

  it("采纳失败时面板保留，失败原因在页面的结果汇总里", async () => {
    adopt.mutateAsync.mockResolvedValue({
      adopted: 0,
      alreadyAdopted: 0,
      failed: 1,
      results: [{ sourceQuestionId: "s-1", publicQuestionId: null, status: "failed", errorCode: "adopt_asset_missing", errorMessage: "x" }],
    });
    await mounted.render(<PublicBankPage />);
    await clickEl(mounted.container.querySelector("tr.is-clickable"));
    await flushMotion();
    await clickEl($body("[data-pool-adopt]"));
    await flushMotion();
    expect($body('[data-pool-detail="s-1"]')).not.toBeNull();
    expect(mounted.container.querySelector('[data-adopt-failure="s-1"]')?.textContent).toContain("配图文件缺失");
  });

  it("已采纳的题在面板里不能再采纳", async () => {
    poolDetailOf({ adoptedQuestionId: "p-9" });
    await mounted.render(<PublicBankPage />);
    await clickEl(mounted.container.querySelector("tr.is-clickable"));
    await flushMotion();
    const button = $body<HTMLButtonElement>("[data-pool-adopt]")!;
    expect(button.disabled).toBe(true);
    expect(button.textContent).toContain("已采纳");
  });

  it("详情读取失败时给出重试，而不是空白面板", async () => {
    const refetch = vi.fn();
    h.useSchoolQuestionDetail.mockReturnValue({ data: undefined, isPending: false, isError: true, refetch });
    await mounted.render(<PublicBankPage />);
    await clickEl(mounted.container.querySelector("tr.is-clickable"));
    await flushMotion();
    expect(document.body.textContent).toContain("题目读取失败");
    const retry = [...document.body.querySelectorAll("button")].find((button) => button.textContent?.trim() === "重试");
    await clickEl(retry);
    expect(refetch).toHaveBeenCalled();
  });
});

describe("公共题详情面板：溯源与被引用", () => {
  const detail = {
    id: "p-1",
    number: "3",
    type: "single",
    stem: "原题干",
    answer: "B",
    analysis: "",
    score: 4,
    subject: "数学",
    grade: "八年级",
    publicStatus: "public",
    paperItemCount: 4,
    assignmentItemCount: 2,
    options: [],
    tags: [],
    assets: [],
    trace: {
      steps: [
        ...TRACE_STEPS,
        { key: "adopted", title: "采纳进公共题库", at: "2026-09-21T02:00:00Z", actor: "平台运营", detail: { sourceDeleted: true } },
        { key: "referenced", title: "被试卷引用", at: "2026-09-22T02:00:00Z", actor: null, detail: { paperCount: 4, assignmentCount: 2, schoolCount: 2 } },
      ],
      references: {
        papers: [{ paperId: "pp-1", title: "期中模拟卷", tenantName: "育才小学", creatorName: "王老师", updatedAt: "2026-09-22T02:00:00Z" }],
        assignments: [{ assignmentId: "as-1", title: "周末作业", tenantName: "实验中学", createdAt: "2026-09-23T02:00:00Z" }],
        totalPapers: 4,
        totalAssignments: 1,
      },
    },
  };

  function detailOf(value: Record<string, unknown>) {
    h.usePublicQuestion.mockImplementation((id: string | null) => ({ data: id ? { ...value, id } : undefined, isPending: false, isError: false, refetch: vi.fn() }));
  }

  async function open() {
    await mounted.render(<PublicBankPage />);
    await openLibraryTab();
    // 点行（不是点题干按钮）
    await clickEl(mounted.container.querySelector("tr.is-clickable td:nth-child(2)"));
    await flushMotion();
  }

  it("点行打开：溯源含已采纳步骤与源题已删除说明；被引用列出租户名、合计与「另有 N 份」", async () => {
    detailOf(detail);
    await open();
    const sheet = $body('[data-public-detail="p-1"]')!;
    const steps = [...sheet.querySelectorAll("[data-trace-section] li.ui-step")].map((node) => node.textContent ?? "");
    expect(steps.some((text) => text.includes("采纳进公共题库") && text.includes("源题已被删除"))).toBe(true);
    expect(steps.at(-1)).toContain("涉及 2 所学校");

    const refs = sheet.querySelector("[data-references-section]")!;
    const papers = refs.querySelector('[data-ref-group="papers"]')!;
    expect(papers.textContent).toContain("期中模拟卷");
    expect(papers.textContent).toContain("育才小学");
    expect(papers.textContent).toContain("共 4 份");
    expect(refs.querySelector('[data-ref-more="papers"]')?.textContent).toContain("另有 3 份");
    expect(refs.querySelector('[data-ref-group="assignments"]')?.textContent).toContain("周末作业");
    expect(refs.querySelector('[data-ref-more="assignments"]')).toBeNull();
  });

  it("保留「公共题不能删除，只能下架」的规则文案，列表行显示 sourceLabel", async () => {
    libraryOf([publicQuestion({ sourceLabel: "八年级期中卷 · 第 3 题" })]);
    await mounted.render(<PublicBankPage />);
    await openLibraryTab();
    expect(mounted.container.querySelector("[data-no-delete-note]")?.textContent).toContain("公共题不能删除，只能下架");
    expect(mounted.container.textContent).toContain("八年级期中卷 · 第 3 题");
  });

  it("没有任何引用、没有追溯步骤时写明，而不是留空", async () => {
    detailOf({ ...detail, trace: { steps: [], references: EMPTY_REFS } });
    await open();
    const sheet = $body('[data-public-detail="p-1"]')!;
    expect(sheet.querySelector("[data-references-section]")?.textContent).toContain("还没有试卷或作业引用");
    expect(sheet.querySelector("[data-trace-section]")?.textContent).toContain("暂无追溯信息");
  });
});
