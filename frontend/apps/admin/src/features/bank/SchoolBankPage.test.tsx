// @vitest-environment happy-dom
/**
 * 校本题库页：列表渲染、多选与浮动操作条、下架的两步确认（说明文案 → 可选原因）与请求体、
 * 错误码文案、空状态、贡献量页签、详情面板。取数钩子整体换成可控假体，组件用真 @jianti/ui。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type * as ApiClient from "@jianti/api-client";
import { ApiError, type SchoolQuestion } from "@jianti/api-client";
import { $body, clickEl, createUiMount, dialogByTitle, flushMotion, pickOption, queryDialog, submitPrompt, typeValue, type UiMounted } from "@jianti/ui/test-utils";

const h = vi.hoisted(() => ({
  useSchoolQuestions: vi.fn(),
  useSchoolQuestion: vi.fn(),
  useSchoolContributions: vi.fn(),
  useTakedownSchoolQuestions: vi.fn(),
}));

vi.mock("@jianti/api-client", async (importOriginal) => {
  const actual = await importOriginal<typeof ApiClient>();
  return {
    ...actual,
    useSchoolQuestions: h.useSchoolQuestions,
    useSchoolQuestion: h.useSchoolQuestion,
    useSchoolContributions: h.useSchoolContributions,
    useTakedownSchoolQuestions: h.useTakedownSchoolQuestions,
  };
});

import SchoolBankPage from "./SchoolBankPage";

function question(patch: Partial<SchoolQuestion> = {}): SchoolQuestion {
  return {
    id: "q-1",
    documentId: "d-1",
    number: "3",
    type: "single",
    stemPreview: "下列函数中，是一次函数的是",
    creatorId: "u-1",
    creatorName: "王老师",
    sharedAt: "2026-09-20T02:05:00Z",
    subject: "数学",
    grade: "八年级",
    tags: [{ id: "t-1", name: "一次函数", source: "manual" }],
    ...patch,
  } as SchoolQuestion;
}

let mounted: UiMounted;
let takedown: { mutateAsync: ReturnType<typeof vi.fn>; isPending: boolean };
const refetch = vi.fn();

function listOf(items: SchoolQuestion[], total = items.length) {
  h.useSchoolQuestions.mockReturnValue({
    data: { items, pagination: { page: 1, pageSize: 20, total, pageCount: total === 0 ? 0 : 1 } },
    isPending: false,
    isError: false,
    isPlaceholderData: false,
    refetch,
  });
}
const lastQuery = () => h.useSchoolQuestions.mock.calls.at(-1)![0] as Record<string, unknown>;

function buttonByText(root: ParentNode, text: string): HTMLButtonElement {
  const hit = [...root.querySelectorAll<HTMLButtonElement>("button")].find((button) => button.textContent?.trim() === text);
  if (!hit) throw new Error(`找不到按钮「${text}」`);
  return hit;
}

beforeEach(() => {
  mounted = createUiMount();
  takedown = { mutateAsync: vi.fn().mockResolvedValue({ questionIds: ["q-1"], takenDown: 1 }), isPending: false };
  h.useTakedownSchoolQuestions.mockReturnValue(takedown);
  h.useSchoolContributions.mockReturnValue({
    data: {
      items: [
        { userId: "u-1", displayName: "王老师", sharedCount: 8, approvedCount: 20 },
        { userId: "u-2", displayName: "李老师", sharedCount: 2, approvedCount: 0 },
        { userId: "u-3", displayName: "赵老师", sharedCount: 4, approvedCount: 8 },
      ],
    },
    isPending: false,
    isError: false,
    refetch: vi.fn(),
  });
  h.useSchoolQuestion.mockReturnValue({ data: undefined, isPending: false, isError: false, refetch: vi.fn() });
  listOf([question(), question({ id: "q-2", number: "5", type: "answer", stemPreview: "解方程", creatorName: "李老师", tags: [] })]);
});

afterEach(async () => {
  await mounted.unmount();
  document.body.innerHTML = "";
  vi.clearAllMocks();
});

describe("SchoolBankPage 列表", () => {
  it("渲染题干预览、题型、创建者、北京时间共享时间与标签", async () => {
    await mounted.render(<SchoolBankPage />);
    const text = mounted.container.textContent ?? "";
    expect(text).toContain("下列函数中，是一次函数的是");
    expect(text).toContain("单选题");
    expect(text).toContain("解答题");
    expect(text).toContain("王老师");
    expect(text).toContain("2026-09-20 10:05");
    expect(text).toContain("一次函数");
    expect(text).toContain("共 2 道题");
  });

  it("筛选接线：教师与关键词进入查询，翻页归 1", async () => {
    await mounted.render(<SchoolBankPage />);
    expect(lastQuery()).toEqual({ page: 1, pageSize: 20 });
    await pickOption("按教师筛选", "李老师");
    expect(lastQuery()).toMatchObject({ page: 1, teacherId: "u-2" });
    const input = mounted.container.querySelector<HTMLInputElement>('input[aria-label="搜索校本题"]')!;
    await typeValue(input, " 一次函数 ");
    await clickEl(buttonByText(mounted.container, "搜索"));
    expect(lastQuery()).toMatchObject({ teacherId: "u-2", q: "一次函数" });
  });

  it("没有任何题目时给出「教师从自己的题库共享」的说明；有筛选时换成筛选空态", async () => {
    listOf([], 0);
    await mounted.render(<SchoolBankPage />);
    expect(mounted.container.textContent).toContain("校本库还没有题目");
    expect(mounted.container.textContent).toContain("共享到校本库");
    await pickOption("按教师筛选", "李老师");
    expect(mounted.container.textContent).toContain("没有符合条件的校本题");
  });

  it("读取失败给重试，不渲染空态", async () => {
    h.useSchoolQuestions.mockReturnValue({ data: undefined, isPending: false, isError: true, isPlaceholderData: false, refetch });
    await mounted.render(<SchoolBankPage />);
    expect(mounted.container.textContent).toContain("校本题列表读取失败");
    await clickEl(buttonByText(mounted.container, "重试"));
    expect(refetch).toHaveBeenCalled();
  });
});

describe("SchoolBankPage 下架流程", () => {
  async function selectFirst() {
    await clickEl(mounted.container.querySelector('button[aria-label="选择第 3 题"]'));
  }

  it("勾选后出现浮动操作条，取消选择后消失；全选框三态", async () => {
    await mounted.render(<SchoolBankPage />);
    expect(mounted.container.querySelector('[role="toolbar"]')).toBeNull();
    await selectFirst();
    const bar = mounted.container.querySelector('[role="toolbar"]');
    expect(bar?.textContent).toContain("已选 1 道");
    const all = mounted.container.querySelector('button[aria-label="选择本页全部题目"]')!;
    expect(all.getAttribute("aria-checked")).toBe("mixed");
    await clickEl(all);
    expect(mounted.container.querySelector('[role="toolbar"]')?.textContent).toContain("已选 2 道");
    expect(all.getAttribute("aria-checked")).toBe("true");
    await clickEl(buttonByText(mounted.container, "取消选择"));
    await flushMotion();
    expect(mounted.container.querySelector('[role="toolbar"]')).toBeNull();
  });

  it("先确认（写明改回私有、不删除、已入卷不受影响），取消则不发请求", async () => {
    await mounted.render(<SchoolBankPage />);
    await selectFirst();
    await clickEl(buttonByText(mounted.container.querySelector('[role="toolbar"]') as HTMLElement, "下架"));
    await flushMotion();
    const dialog = dialogByTitle("下架 1 道校本题");
    const copy = dialog.textContent ?? "";
    expect(copy).toContain("改回教师私有");
    expect(copy).toContain("不会被删除");
    expect(copy).toContain("已经被编入试卷");
    expect(copy).toContain("不受影响");
    await clickEl(dialog.querySelector("[data-dialog-cancel]"));
    await flushMotion();
    expect(takedown.mutateAsync).not.toHaveBeenCalled();
    expect(queryDialog("填写下架原因")).toBeNull();
  });

  it("确认后填写原因，请求体带 questionIds 与去空白的 reason，并清掉已选", async () => {
    await mounted.render(<SchoolBankPage />);
    await selectFirst();
    await clickEl(buttonByText(mounted.container.querySelector('[role="toolbar"]') as HTMLElement, "下架"));
    await flushMotion();
    await clickEl(dialogByTitle("下架 1 道校本题").querySelector("[data-dialog-confirm]"));
    await flushMotion();
    expect(takedown.mutateAsync).not.toHaveBeenCalled();
    await submitPrompt("填写下架原因", "  题干有误  ");
    expect(takedown.mutateAsync).toHaveBeenCalledWith({ questionIds: ["q-1"], reason: "题干有误" });
    await flushMotion();
    expect(mounted.container.querySelector('[role="toolbar"]')).toBeNull();
  });

  it("原因留空是允许的：请求体里没有 reason", async () => {
    await mounted.render(<SchoolBankPage />);
    await selectFirst();
    await clickEl(buttonByText(mounted.container.querySelector('[role="toolbar"]') as HTMLElement, "下架"));
    await flushMotion();
    await clickEl(dialogByTitle("下架 1 道校本题").querySelector("[data-dialog-confirm]"));
    await flushMotion();
    await clickEl(dialogByTitle("填写下架原因").querySelector("[data-dialog-confirm]"));
    await flushMotion();
    expect(takedown.mutateAsync).toHaveBeenCalledWith({ questionIds: ["q-1"] });
  });

  it("not_found 按错误码提示并刷新列表，已选保留", async () => {
    takedown.mutateAsync.mockRejectedValue(new ApiError("not_found", 404, "题目不存在", {}));
    await mounted.render(<SchoolBankPage />);
    await selectFirst();
    await clickEl(buttonByText(mounted.container.querySelector('[role="toolbar"]') as HTMLElement, "下架"));
    await flushMotion();
    await clickEl(dialogByTitle("下架 1 道校本题").querySelector("[data-dialog-confirm]"));
    await flushMotion();
    await clickEl(dialogByTitle("填写下架原因").querySelector("[data-dialog-confirm]"));
    await flushMotion();
    expect(mounted.container.textContent).toContain("已经不在校本库里");
    expect(refetch).toHaveBeenCalled();
    expect(mounted.container.querySelector('[role="toolbar"]')?.textContent).toContain("已选 1 道");
  });
});

describe("SchoolBankPage 详情与贡献量", () => {
  it("点题干打开详情面板，面板里可以只下架这一道", async () => {
    h.useSchoolQuestion.mockImplementation((id: string | null) => ({
      data: id
        ? {
            ...question({ id }),
            stem: "题干全文",
            answer: "B",
            analysis: "",
            options: [
              { key: "A", content: "y=2" },
              { key: "B", content: "y=2x+1" },
            ],
            assets: [],
            score: 4,
            tags: [],
          }
        : undefined,
      isPending: false,
      isError: false,
      refetch: vi.fn(),
    }));
    await mounted.render(<SchoolBankPage />);
    await clickEl(mounted.container.querySelector('[data-open-question="q-1"]'));
    await flushMotion();
    const sheet = $body('[data-question-detail="q-1"]');
    expect(sheet?.textContent).toContain("题干全文");
    expect(sheet?.textContent).toContain("y=2x+1");
    expect(sheet?.textContent).toContain("暂无解析");
    await clickEl(buttonByText(document.body, "下架这道题"));
    await flushMotion();
    expect(queryDialog("下架 1 道校本题")).not.toBeNull();
  });

  const DETAIL_WITH_TRACE = (id: string) => ({
    ...question({ id }),
    stem: "题干全文",
    answer: "B",
    analysis: "",
    options: [],
    assets: [],
    score: 4,
    tags: [],
    trace: {
      steps: [
        { key: "uploaded", title: "上传原卷", at: "2026-09-18T01:00:00Z", actor: "王老师", detail: { documentName: "八上期中卷", questionNumber: "3", pageNumber: 2 } },
        { key: "reviewed", title: "审核入库", at: "2026-09-18T02:00:00Z", actor: null, detail: {} },
        { key: "shared", title: "共享到校本库", at: "2026-09-20T02:05:00Z", actor: "王老师", detail: {} },
      ],
      references: {
        papers: [{ paperId: "p-1", title: "期中复习卷", tenantName: null, creatorName: "李老师", updatedAt: "2026-09-25T03:00:00Z" }],
        assignments: [],
        totalPapers: 60,
        totalAssignments: 0,
      },
    },
  });

  it("点整行（不含勾选框）打开详情；勾选框不会打开详情", async () => {
    h.useSchoolQuestion.mockImplementation((id: string | null) => ({ data: id ? DETAIL_WITH_TRACE(id) : undefined, isPending: false, isError: false, refetch: vi.fn() }));
    await mounted.render(<SchoolBankPage />);
    await clickEl(mounted.container.querySelector('input[type="checkbox"][aria-label="选择第 3 题"], [role="checkbox"][aria-label="选择第 3 题"]'));
    await flushMotion();
    expect(document.body.textContent).toContain("已选 1 道");
    expect($body('[data-question-detail="q-1"]')).toBeNull();
    const row = mounted.container.querySelector('[data-open-question="q-1"]')!.closest("tr")!;
    await clickEl(row);
    await flushMotion();
    expect($body('[data-question-detail="q-1"]')).not.toBeNull();
  });

  it("列表行显示 sourceLabel", async () => {
    listOf([question({ sourceLabel: "八上期中卷 · 第 3 题" })]);
    await mounted.render(<SchoolBankPage />);
    expect(mounted.container.textContent).toContain("八上期中卷 · 第 3 题");
  });

  it("详情用 Stepper 画来源时间线，列出本校引用并提示被截断；不出现学校名", async () => {
    h.useSchoolQuestion.mockImplementation((id: string | null) => ({ data: id ? DETAIL_WITH_TRACE(id) : undefined, isPending: false, isError: false, refetch: vi.fn() }));
    await mounted.render(<SchoolBankPage />);
    await clickEl(mounted.container.querySelector('[data-open-question="q-1"]'));
    await flushMotion();
    const trace = $body("[data-question-trace]")!;
    const items = [...trace.querySelectorAll("ol.ui-stepper > li")];
    expect(items.map((li) => li.querySelector(".ui-step-title")?.textContent)).toEqual(["上传原卷", "审核入库", "共享到校本库"]);
    expect(items[2]?.getAttribute("aria-current")).toBe("step");
    expect(items[0]?.textContent).toContain("王老师 · 八上期中卷 · 第 3 题 · 第 2 页");
    expect(items[2]?.textContent).toContain("2026-09-20 10:05");
    const refs = $body("[data-question-references]")!;
    expect(refs.textContent).toContain("试卷（60）");
    expect(refs.textContent).toContain("期中复习卷");
    expect(refs.textContent).toContain("共 60 份，仅列出最近 1 份");
  });

  it("贡献量页签：按共享量排序的条形列表，入库为 0 时占比显示「—」而不是 0%", async () => {
    await mounted.render(<SchoolBankPage />);
    await clickEl([...mounted.container.querySelectorAll<HTMLElement>('[role="tab"]')].find((tab) => tab.textContent?.includes("贡献量")));
    await flushMotion();
    const items = [...mounted.container.querySelectorAll("[data-contribution]")];
    expect(items.map((item) => item.getAttribute("data-contribution"))).toEqual(["u-1", "u-3", "u-2"]);
    expect(items[0]?.textContent).toContain("共享 8");
    expect(items[0]?.textContent).toContain("占比 40%");
    expect(items[2]?.textContent).toContain("占比 —");
    expect(items[2]?.textContent).not.toContain("0%");
    expect(mounted.container.textContent).toContain("全校已共享 14 道题");
  });
});
