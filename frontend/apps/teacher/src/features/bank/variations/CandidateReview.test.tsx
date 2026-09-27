// @vitest-environment happy-dom
/**
 * `CandidateReview`（Task 16）——两层：
 * 1. 直接挂组件（props-in / callbacks-out）：摘要行（含「规则层淘汰 M 道」与可展开的淘汰原因）、候选卡的结论 / 分数 /
 *    题图 / 选项 / 答案解析 / 变化 / 审校问题、底栏计数与按钮的禁用；
 * 2. 经 `VariationDialog`（Approach A：api-client 的生成函数与两个 mutation hook 打桩）：候选全部预选、取消勾选、
 *    「采用已选」只带勾着的 id、成功后回调新入库的题数与质量模式。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { QueryClientProvider, type QueryClient } from "@tanstack/react-query";

import { ApiError, createQueryClient, type VariationRunOut } from "@jianti/api-client";

import { buttonByText, click, createMount, type Mounted } from "../../settings/shared/domTestUtils";
import { makeQuestion } from "../bankFixtures";
import { CandidateReview, type CandidateReviewProps } from "./CandidateReview";
import { makeCandidate, makeRun } from "./variationFixtures";
import { VariationDialog } from "./VariationDialog";

const h = vi.hoisted(() => ({
  generate: vi.fn(),
  accept: vi.fn(),
  discard: vi.fn(),
}));

vi.mock("@jianti/api-client", async () => {
  const actual = await vi.importActual<Record<string, unknown>>("@jianti/api-client");
  return {
    ...actual,
    generateVariations: (...args: unknown[]) => h.generate(...args),
    fetchVariationRunByKey: async () => null,
    useModelProfiles: () => ({ data: { items: [], defaultProfileId: null }, isLoading: false, isError: false }),
    useAcceptVariationCandidates: () => ({ isPending: false, mutateAsync: (variables: unknown) => h.accept(variables) }),
    useDiscardVariationRun: () => ({ isPending: false, mutateAsync: (variables: unknown) => h.discard(variables) }),
  };
});

let mounted: Mounted;
let client: QueryClient;

beforeEach(() => {
  mounted = createMount();
  client = createQueryClient();
  for (const fn of [h.generate, h.accept, h.discard]) fn.mockReset();
});

afterEach(async () => {
  await mounted.unmount();
  client.clear();
});

const $ = <T extends Element = HTMLElement>(selector: string) => mounted.container.querySelector<T>(selector);
const $$ = (selector: string) => [...mounted.container.querySelectorAll<HTMLElement>(selector)];

async function settle(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

// ---------------------------------------------------------------------------
// 1. 直接挂组件
// ---------------------------------------------------------------------------

function props(over: Partial<CandidateReviewProps> = {}): CandidateReviewProps {
  return {
    run: makeRun(),
    selected: ["cand-1", "cand-2"],
    busy: null,
    error: null,
    onToggle: vi.fn(),
    onAccept: vi.fn(),
    onDiscard: vi.fn(),
    ...over,
  };
}

async function renderReview(value: CandidateReviewProps) {
  await mounted.render(<CandidateReview {...value} />);
}

describe("CandidateReview 摘要行", () => {
  it("独立审校完成 · 命题 · 审校 · 修订 N 道 · 规则层淘汰 M 道；淘汰原因可展开", async () => {
    const run = makeRun();
    run.workflow = {
      ...run.workflow,
      generator: "通义千问",
      reviewer: "DeepSeek",
      revised: 1,
      rejectedCandidateCount: 2,
      rejectedReasons: ["候选 3：答案与选项不一致", "候选 4：与原题重复"],
    };
    await renderReview(props({ run }));

    expect($(".variation-workflow-summary > span")?.textContent).toContain("独立审校完成");
    expect($(".variation-workflow-summary small")?.textContent).toBe("命题：通义千问 · 审校：DeepSeek · 修订 1 道 · 规则层淘汰 2 道");
    expect($(".variation-rejected-reasons")).toBeNull();

    const toggle = buttonByText($(".variation-workflow-summary")!, "规则层淘汰 2 道")!;
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    await click(toggle);
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    expect($$(".variation-rejected-reasons li").map((item) => item.textContent)).toEqual([
      "候选 3：答案与选项不一致",
      "候选 4：与原题重复",
    ]);
    await click(toggle);
    expect($(".variation-rejected-reasons")).toBeNull();
  });

  it("快速模式：规则校验完成；没有审校、没有修订时不写；淘汰 0 道照样显示但不是开关", async () => {
    const run = makeRun({ qualityMode: "quick" });
    run.workflow = { ...run.workflow, generator: "通义千问", reviewer: null, revised: 0, rejectedCandidateCount: 0, rejectedReasons: [] };
    await renderReview(props({ run }));

    expect($(".variation-workflow-summary > span")?.textContent).toContain("规则校验完成");
    expect($(".variation-workflow-summary small")?.textContent).toBe("命题：通义千问 · 规则层淘汰 0 道");
    expect($(".variation-rejected-toggle")).toBeNull();
  });
});

describe("CandidateReview 候选卡", () => {
  it("结论 + 分数、题干、选项、答案与解析、变化、审校发现的问题", async () => {
    const run = makeRun({
      candidates: [
        makeCandidate(1, { review: { mode: "multi_agent", status: "revised", score: 82, issues: ["答案单位缺失", "解析跳步"], reviewer: "DeepSeek" } }),
        makeCandidate(2, { review: { mode: "multi_agent", status: "passed", score: 95, issues: [], reviewer: "DeepSeek" } }),
        makeCandidate(3, { review: { mode: "rules", status: "rules_passed", score: null, issues: [], reviewer: null } }),
      ],
    });
    await renderReview(props({ run, selected: ["cand-1", "cand-2", "cand-3"] }));

    const cards = $$(".variation-candidate");
    expect(cards).toHaveLength(3);
    expect(cards.map((card) => card.querySelector("header b")?.textContent)).toEqual(["候选 1", "候选 2", "候选 3"]);
    expect(cards.map((card) => card.querySelector(".review-verdict")?.textContent)).toEqual([
      "审校后已修订 · 82 分",
      "审校通过 · 95 分",
      "规则通过",
    ]);
    expect(cards[0]!.querySelector(".review-verdict")?.className).toBe("review-verdict revised");
    expect(cards[2]!.querySelector(".review-verdict")?.className).toBe("review-verdict rules_passed");
    expect(cards[0]!.querySelector(".candidate-stem")?.textContent).toContain("候选题干 1");
    expect([...cards[0]!.querySelectorAll(".candidate-options > span")].map((option) => option.textContent)).toEqual(["A1", "B2"]);
    expect(cards[0]!.querySelector("details summary")?.textContent).toBe("查看答案与解析");
    expect(cards[0]!.querySelector("details")?.textContent).toContain("候选解析 1");
    expect(cards[0]!.querySelector(".candidate-change")?.textContent).toBe("变化：改了数值 1");
    expect(cards[0]!.querySelector(".candidate-issues")?.textContent).toBe("审校发现并处理：答案单位缺失；解析跳步");
    expect(cards[1]!.querySelector(".candidate-issues")).toBeNull();
  });

  it("题图预览：diagramPreviewUrl + altText 作标题；没有 altText 时 alt 用「候选 n 题图」、不出标题", async () => {
    const base = makeCandidate(1);
    const run = makeRun({
      candidates: [
        makeCandidate(1, { diagramPreviewUrl: "https://files.example/d1.png", question: { ...base.question, diagram: { altText: "直角三角形 ABC" } } }),
        makeCandidate(2, { diagramPreviewUrl: "https://files.example/d2.png" }),
        makeCandidate(3),
      ],
    });
    await renderReview(props({ run }));

    const [first, second, third] = $$(".variation-candidate");
    expect(first!.querySelector<HTMLImageElement>(".candidate-diagram img")?.getAttribute("src")).toBe("https://files.example/d1.png");
    expect(first!.querySelector<HTMLImageElement>(".candidate-diagram img")?.alt).toBe("直角三角形 ABC");
    expect(first!.querySelector(".candidate-diagram figcaption")?.textContent).toBe("直角三角形 ABC");
    expect(second!.querySelector<HTMLImageElement>(".candidate-diagram img")?.alt).toBe("候选 2 题图");
    expect(second!.querySelector(".candidate-diagram figcaption")).toBeNull();
    expect(third!.querySelector(".candidate-diagram")).toBeNull();
  });

  it("勾选状态来自 selected；点勾选框回调 onToggle(候选 id)", async () => {
    const value = props({ selected: ["cand-2"] });
    await renderReview(value);

    const [first, second] = $$(".variation-candidate");
    expect(first!.className).toBe("variation-candidate");
    expect(second!.className).toBe("variation-candidate selected");
    expect(first!.querySelector(".variation-candidate-check")?.getAttribute("aria-label")).toBe("采用候选 1");
    expect(second!.querySelector(".variation-candidate-check")?.getAttribute("aria-label")).toBe("取消采用候选 2");

    await click(first!.querySelector(".variation-candidate-check"));
    expect(value.onToggle).toHaveBeenCalledWith("cand-1");
  });
});

describe("CandidateReview 底栏", () => {
  it("已选 x / n 道；采用已选 (x)；放弃本批", async () => {
    const value = props({ selected: ["cand-1"] });
    await renderReview(value);

    expect($("footer p")?.textContent).toBe("已选 1 / 2 道；只有点击“采用已选”后才会进入正式题库。");
    await click(buttonByText($("footer")!, "采用已选 (1)"));
    await click(buttonByText($("footer")!, "放弃本批"));
    expect(value.onAccept).toHaveBeenCalledTimes(1);
    expect(value.onDiscard).toHaveBeenCalledTimes(1);
  });

  it("一个没选：采用已选 (0) 置灰", async () => {
    await renderReview(props({ selected: [] }));
    expect(buttonByText($("footer")!, "采用已选 (0)")?.disabled).toBe(true);
    expect(buttonByText($("footer")!, "放弃本批")?.disabled).toBe(false);
  });

  it("采用中 / 放弃中：两个按钮与勾选框全部锁住，文案换成进行时；错误显示在底栏上方", async () => {
    await renderReview(props({ busy: "accepting", error: "原题在生成后发生了变化，请放弃本批并重新生成" }));
    expect(buttonByText($("footer")!, "正在入库…")?.disabled).toBe(true);
    expect(buttonByText($("footer")!, "放弃本批")?.disabled).toBe(true);
    expect($$(".variation-candidate-check").every((button) => (button as HTMLButtonElement).disabled)).toBe(true);
    expect($(".form-error")?.textContent).toBe("原题在生成后发生了变化，请放弃本批并重新生成");

    await renderReview(props({ busy: "discarding" }));
    expect(buttonByText($("footer")!, "放弃中…")?.disabled).toBe(true);
    expect(buttonByText($("footer")!, "采用已选 (2)")?.disabled).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// 2. 经 VariationDialog：预选、取消勾选、采用只带所选 id
// ---------------------------------------------------------------------------

const onAccepted = vi.fn();
const onDiscarded = vi.fn();
const onClose = vi.fn();

async function openReviewing(run: VariationRunOut) {
  h.generate.mockResolvedValue({ run, cached: false });
  onAccepted.mockReset();
  onDiscarded.mockReset();
  onClose.mockReset();
  await mounted.render(
    <QueryClientProvider client={client}>
      <VariationDialog question={makeQuestion({ id: "q-1" })} onClose={onClose} onAccepted={onAccepted} onDiscarded={onDiscarded} />
    </QueryClientProvider>,
  );
  await click(buttonByText($(".variation-dialog > footer")!, "开始生成"));
  await settle();
}

describe("CandidateReview 经对话框", () => {
  it("候选全部预选；取消勾选一道后「采用已选」只带剩下的 id（按候选顺序），成功回调题数与质量模式", async () => {
    const run = makeRun({ runId: "run-7", candidates: [makeCandidate(1), makeCandidate(2), makeCandidate(3)] });
    h.accept.mockResolvedValue({ runId: "run-7", accepted: 2, questions: [] });
    await openReviewing(run);

    expect($$(".variation-candidate.selected")).toHaveLength(3);
    expect($(".variation-dialog > footer p")?.textContent).toBe("已选 3 / 3 道；只有点击“采用已选”后才会进入正式题库。");

    await click($('[data-candidate-id="cand-2"] .variation-candidate-check'));
    expect($$(".variation-candidate.selected").map((card) => card.dataset.candidateId)).toEqual(["cand-1", "cand-3"]);
    expect($(".variation-dialog > footer p")?.textContent).toBe("已选 2 / 3 道；只有点击“采用已选”后才会进入正式题库。");

    await click(buttonByText($(".variation-dialog > footer")!, "采用已选 (2)"));
    await settle();

    expect(h.accept).toHaveBeenCalledTimes(1);
    expect(h.accept).toHaveBeenCalledWith({ runId: "run-7", candidateIds: ["cand-1", "cand-3"] });
    expect(onAccepted).toHaveBeenCalledWith(2, "reviewed");
  });

  it("全部取消勾选 → 采用已选 (0) 置灰，不发请求", async () => {
    await openReviewing(makeRun());
    await click($('[data-candidate-id="cand-1"] .variation-candidate-check'));
    await click($('[data-candidate-id="cand-2"] .variation-candidate-check'));

    const button = buttonByText($(".variation-dialog > footer")!, "采用已选 (0)")!;
    expect(button.disabled).toBe(true);
    await click(button);
    expect(h.accept).not.toHaveBeenCalled();
  });

  it("采用失败（source_changed）→ 留在审阅、显示服务端按情形写的文案（final-review-D M4：透传 detail，不用固定兜底），勾选不变，可以再放弃本批", async () => {
    h.accept.mockRejectedValue(new ApiError("source_changed", 409, "原题在采用前发生了变化，请放弃本批并重新生成", {}));
    h.discard.mockResolvedValue(makeRun({ status: "cancelled" }));
    await openReviewing(makeRun());

    await click(buttonByText($(".variation-dialog > footer")!, "采用已选 (2)"));
    await settle();

    expect($(".variation-dialog > .form-error")?.textContent).toBe("原题在采用前发生了变化，请放弃本批并重新生成");
    expect($$(".variation-candidate.selected")).toHaveLength(2);
    expect(onAccepted).not.toHaveBeenCalled();

    await click(buttonByText($(".variation-dialog > footer")!, "放弃本批"));
    await settle();
    expect(h.discard).toHaveBeenCalledWith("run-1");
    expect(onDiscarded).toHaveBeenCalledTimes(1);
  });

  it("快速模式的一批：采用成功回调 qualityMode = quick", async () => {
    h.accept.mockResolvedValue({ runId: "run-1", accepted: 1, questions: [] });
    await openReviewing(makeRun({ qualityMode: "quick" }));
    await click($('[data-candidate-id="cand-2"] .variation-candidate-check'));
    await click(buttonByText($(".variation-dialog > footer")!, "采用已选 (1)"));
    await settle();

    expect(onAccepted).toHaveBeenCalledWith(1, "quick");
  });
});
