// @vitest-environment happy-dom
/**
 * `QuestionEditor` 的字段编辑与标签目录契约（docs/plan/10 §3.6、docs/rebuild/10 §2.4c）。
 *
 * 三条：
 *
 * 1. **字段编辑一律走 `PATCH_QUESTION_FIELD`**（这里覆盖题号文本框；选项数组的整值替换在
 *    reducer 测试里钉死，组件这一侧的职责只是把值透传出去）。
 * 2. **标签目录 = 预设 ∪ 本租户已有标签**：预设侧由**本节学科** + 文档学段推导
 *    （`presetTags`），租户侧来自 `useTags()`；改节学科后预设侧必须**重新推导**
 *    （验收 27/37），租户侧不受影响。**没有自由输入**——标签只能从这份目录里选
 *    （验收 28：标签只能从该学段学科的目录中选）。
 * 3. **挂标签按名字整体替换**，同时 ① dispatch `ADD_TAG` ② 调 `PUT /questions/{id}/tags`
 *    并断言请求形状。
 *
 * 需要用 QueryClient（`useTags`/`useSetQuestionTags` 是 TanStack Query 钩子）：预置
 * `qk.tags()` 的缓存数据让租户侧标签同步可见，`fetch` 用 stub 收集请求。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, createElement, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { domMax } from "motion/react";
import { UiProviders } from "@jianti/ui";
import { pickOption } from "@jianti/ui/test-utils";

import { qk } from "@jianti/api-client";
import { presetTags, stageFromGrade } from "@jianti/domain";

import { QuestionEditor } from "./QuestionEditor";
import {
  initReviewState,
  reviewReducer,
  type ReviewAction,
  type ReviewQuestion,
  type ReviewSection,
} from "./reviewMachine";

const REGION = { x: 8, y: 8, width: 84, height: 36 };

const SECTION: ReviewSection = {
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

const OTHER_SECTION: ReviewSection = { ...SECTION, id: "s-2", label: "二、填空题", ordinal: 1 };

/** 直接构造客户端投影（编辑器只吃投影，不关心 wire → 投影的映射，那在 reducer 测试里）。 */
function makeQuestion(over: Partial<ReviewQuestion> = {}): ReviewQuestion {
  return {
    id: "q-1",
    sectionId: "s-1",
    number: "1",
    type: "single",
    stem: "设 $x>0$，求函数的最小值。",
    options: [
      { key: "A", content: "1" },
      { key: "B", content: "2" },
    ],
    answer: "A",
    answerSource: null,
    answerStatus: "present",
    analysis: "",
    score: 5,
    page: 1,
    bbox: REGION,
    regions: [
      { id: "r-1", pageId: "p-1", pageNumber: 1, bbox: REGION, position: 0, source: "manual" },
      { id: "r-2", pageId: "p-2", pageNumber: 2, bbox: REGION, position: 1, source: "manual" },
    ],
    answerRegions: [],
    assets: [],
    tags: [],
    aiTagNames: [],
    tagSuggestions: [],
    materialId: null,
    materialOrder: null,
    status: "pending",
    needsHumanReview: false,
    confidence: 0.9,
    consistency: "both_agree",
    fieldDiffs: [],
    sources: [],
    merge: null,
    mergeTarget: null,
    mergeOptOut: false,
    ...over,
  };
}

/** 09c：题型 / 分节下拉换成共用 Select，挂载处在 QueryClientProvider 外再包 `UiProviders`。 */
function UiQueryProviders({ client, children }: { client: QueryClient; children?: ReactNode }) {
  return createElement(UiProviders, {
    motionFeatures: domMax,
    children: createElement(QueryClientProvider, { client }, children),
  });
}

let container: HTMLDivElement;
let root: Root;
let queryClient: QueryClient;
let fetchMock: ReturnType<typeof vi.fn>;

const TENANT_TAG = { id: "t-9", name: "自定义·校本题" };

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  fetchMock = vi.fn(
    async () =>
      new Response(JSON.stringify([TENANT_TAG]), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
  );
  vi.stubGlobal("fetch", fetchMock);
  queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity, gcTime: Infinity } },
  });
  // 预置「本租户已有标签」——`useTags()` 首帧就能同步读到，不需要等异步取数。
  queryClient.setQueryData(qk.tags(), [TENANT_TAG]);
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

/** 框选入口（跨页补框 / 数值微调）需要的舞台侧上下文；测试默认停在第 1 页、region 模式。 */
const BOX_CONTEXT = {
  pageNumbers: [1, 2, 3] as readonly number[],
  currentPage: 1,
  boxMode: "region" as const,
  selectedAssetId: null,
};

function renderEditor(
  question: ReviewQuestion,
  section: ReviewSection,
  dispatch: (action: ReviewAction) => void,
  boxContext: typeof BOX_CONTEXT = BOX_CONTEXT,
) {
  root.render(
    createElement(
      UiQueryProviders,
      { client: queryClient },
      createElement(QuestionEditor, {
        question,
        section,
        sections: [SECTION, OTHER_SECTION],
        grade: "高三",
        dispatch,
        ...boxContext,
      }),
    ),
  );
}

async function mount(
  question: ReviewQuestion,
  section: ReviewSection = SECTION,
  dispatch: (action: ReviewAction) => void = () => {},
  boxContext: typeof BOX_CONTEXT = BOX_CONTEXT,
) {
  await act(async () => {
    renderEditor(question, section, dispatch, boxContext);
  });
}

/** 标签建议区里当前出现的名字（按钮里还有「自定义」角标，只取第一个文本节点）。 */
function suggestionNames(): string[] {
  return Array.from(container.querySelectorAll(".tag-suggestions button")).map(
    (button) => button.firstChild?.textContent ?? "",
  );
}

/** 取出所有 PUT 请求（`[url, init]`）。 */
function putCalls(): Array<[string, RequestInit]> {
  return fetchMock.mock.calls.filter(
    (call) => String((call[1] as RequestInit | undefined)?.method ?? "GET").toUpperCase() === "PUT",
  ) as unknown as Array<[string, RequestInit]>;
}

const setInputValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
const setTextareaValue = Object.getOwnPropertyDescriptor(
  HTMLTextAreaElement.prototype,
  "value",
)!.set!;

describe("QuestionEditor", () => {
  it("改字段（题号）派发 PATCH_QUESTION_FIELD", async () => {
    const dispatch = vi.fn();
    await mount(makeQuestion(), SECTION, dispatch);

    const number = container.querySelector<HTMLInputElement>('input[aria-label="题号"]')!;
    expect(number.value).toBe("1");
    await act(async () => {
      setInputValue.call(number, "9");
      number.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(dispatch).toHaveBeenCalledWith({
      type: "PATCH_QUESTION_FIELD",
      questionId: "q-1",
      field: "number",
      value: "9",
    });

    // 解析（textarea）同样透传。
    dispatch.mockClear();
    const analysis = container.querySelector<HTMLTextAreaElement>('textarea[aria-label="解析"]')!;
    await act(async () => {
      setTextareaValue.call(analysis, "由均值不等式得…");
      analysis.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(dispatch).toHaveBeenCalledWith({
      type: "PATCH_QUESTION_FIELD",
      questionId: "q-1",
      field: "analysis",
      value: "由均值不等式得…",
    });
  });

  it("文本字段有 MathText 预览，跨页 region 标出页码且首段标为主页", async () => {
    await mount(makeQuestion());

    // 题干/答案/解析各一块预览。
    expect(container.querySelectorAll(".render-preview")).toHaveLength(3);

    const chips = container.querySelectorAll<HTMLElement>(".cross-page-regions .region-chip");
    expect(Array.from(chips).map((chip) => chip.textContent)).toEqual(["第 1 页主页", "第 2 页"]);
    expect(chips[0]!.classList.contains("primary")).toBe(true);
    expect(chips[1]!.classList.contains("primary")).toBe(false);
    expect(chips[0]!.querySelector(".region-primary-badge")!.textContent).toBe("主页");
    expect(chips[1]!.querySelector(".region-primary-badge")).toBeNull();
  });

  it("标签目录是 预设(本节学科) ∪ 本租户已有，且租户侧标为自定义", async () => {
    await mount(makeQuestion());

    const names = suggestionNames();
    // 数学 · 高中 的预设两侧都在（commonBySubject + mathTags.high）。
    expect(names).toContain("数与式");
    expect(names).toContain("立体几何");
    // 本租户已有标签。
    expect(names).toContain(TENANT_TAG.name);

    const tenantButton = Array.from(
      container.querySelectorAll<HTMLButtonElement>(".tag-suggestions button"),
    ).find((button) => button.textContent!.includes(TENANT_TAG.name))!;
    expect(tenantButton.querySelector("i")!.textContent).toBe("自定义");
    // 预设项没有「自定义」角标。
    const presetButton = Array.from(
      container.querySelectorAll<HTMLButtonElement>(".tag-suggestions button"),
    ).find((button) => button.textContent!.includes("数与式"))!;
    expect(presetButton.querySelector("i")).toBeNull();
  });

  it("改节学科后预设侧重新推导，租户侧不变", async () => {
    await mount(makeQuestion(), SECTION);
    expect(suggestionNames()).toContain("数与式");

    await act(async () => {
      renderEditor(makeQuestion(), { ...SECTION, subject: "物理" }, () => {});
    });

    const names = suggestionNames();
    expect(names).toContain("力学"); // 物理预设
    expect(names).not.toContain("数与式"); // 数学预设消失
    expect(names).toContain(TENANT_TAG.name); // 租户标签不随学科变
  });

  it("挂标签：dispatch ADD_TAG 并按名字 PUT 整份列表（请求形状）", async () => {
    const dispatch = vi.fn();
    await mount(makeQuestion(), SECTION, dispatch);

    const button = Array.from(
      container.querySelectorAll<HTMLButtonElement>(".tag-suggestions button"),
    ).find((item) => item.textContent!.includes("函数"))!;
    await act(async () => {
      button.click();
    });

    expect(dispatch).toHaveBeenCalledWith({ type: "ADD_TAG", questionId: "q-1", tag: "函数" });

    const calls = putCalls();
    expect(calls).toHaveLength(1);
    expect(calls[0]![0]).toBe("/api/questions/q-1/tags");
    expect(JSON.parse(String(calls[0]![1].body))).toEqual({ names: ["函数"] });

    // 落库后失效标签词表缓存（让目录的租户侧随后收敛到服务端）。
    await act(async () => {
      await Promise.resolve();
    });
  });

  it("摘标签：dispatch REMOVE_TAG 并 PUT 掉它", async () => {
    const dispatch = vi.fn();
    await mount(makeQuestion({ tags: ["函数", "立体几何"] }), SECTION, dispatch);

    const chip = Array.from(container.querySelectorAll<HTMLButtonElement>(".tag-list button")).find(
      (item) => item.textContent!.includes("函数"),
    )!;
    await act(async () => {
      chip.click();
    });

    expect(dispatch).toHaveBeenCalledWith({ type: "REMOVE_TAG", questionId: "q-1", tag: "函数" });
    expect(JSON.parse(String(putCalls()[0]![1].body))).toEqual({ names: ["立体几何"] });
  });

  it("标签只能从目录中选：没有自由输入入口，可挂的名字都在目录内", async () => {
    await mount(makeQuestion());

    // 验收 28「标签只能从该学段学科的目录中选」：自由输入整块被移除。
    expect(container.querySelector(".tag-input")).toBeNull();
    expect(container.querySelector('input[aria-label="新标签"]')).toBeNull();
    expect(container.querySelector('button[aria-label="加入标签"]')).toBeNull();

    // 唯一能挂标签的入口是建议按钮，且每个名字都在「预设 ∪ 本租户已有」目录里。
    const offered = new Set([
      ...presetTags("数学", stageFromGrade("高三")),
      TENANT_TAG.name,
    ]);
    const names = suggestionNames();
    expect(names.length).toBeGreaterThan(0);
    for (const name of names) expect(offered.has(name)).toBe(true);
  });

  it("换分节派发 MOVE_QUESTION_TO_SECTION", async () => {
    const dispatch = vi.fn();
    await mount(makeQuestion(), SECTION, dispatch);

    await pickOption("所属分节", "二、填空题");

    expect(dispatch).toHaveBeenCalledWith({
      type: "MOVE_QUESTION_TO_SECTION",
      questionId: "q-1",
      sectionId: "s-2",
    });
  });

  it("跨页补框入口派发 ADD_REGION（默认落点 = 当前页）", async () => {
    const dispatch = vi.fn();
    // 没有任何 region 的题 → 出现「从第 N 页开始框选」这一支。
    await mount(makeQuestion({ regions: [] }), SECTION, dispatch, {
      ...BOX_CONTEXT,
      currentPage: 2,
    });

    const chip = container.querySelector<HTMLButtonElement>("[data-add-region]")!;
    expect(chip.textContent).toContain("从第 2 页开始框选");
    await act(async () => {
      chip.click();
    });
    expect(dispatch).toHaveBeenCalledWith({
      type: "ADD_REGION",
      questionId: "q-1",
      pageNumber: 2,
    });
  });

  it("数值输入派发与拖拽同一个 PATCH_BOX，且按 applyMove/applyResize 钳制", async () => {
    const dispatch = vi.fn();
    await mount(makeQuestion(), SECTION, dispatch);

    const x = container.querySelector<HTMLInputElement>('input[aria-label="框选 X"]')!;
    expect(x.value).toBe("8.0");
    await act(async () => {
      setInputValue.call(x, "200"); // 远超右边界
      x.dispatchEvent(new Event("input", { bubbles: true }));
    });
    // 拖动同规则：x ∈ [0, 100 - width] = [0, 16]，尺寸不变。
    expect(dispatch).toHaveBeenCalledWith({
      type: "PATCH_BOX",
      box: { x: 16, y: 8, width: 84, height: 36 },
    });

    dispatch.mockClear();
    const width = container.querySelector<HTMLInputElement>('input[aria-label="框选 宽"]')!;
    await act(async () => {
      setInputValue.call(width, "200"); // 远超右边界
      width.dispatchEvent(new Event("input", { bubbles: true }));
    });
    // 缩放同规则：width ∈ [3, 100 - x] = [3, 92]，**原点不动**。
    expect(dispatch).toHaveBeenCalledWith({
      type: "PATCH_BOX",
      box: { x: 8, y: 8, width: 92, height: 36 },
    });
  });
});

describe("QuestionEditor × reducer：派发形状真的被 reducer 接住", () => {
  it("PATCH_QUESTION_FIELD(number) 的载荷走到 reducer 后题号确实变了", () => {
    // 组件只负责把值透传出去；用 reducer 跑一遍同形状的动作，确认这条契约不是"只在 mock 里对"。
    const state = initReviewState(editorPayload());
    const next = reviewReducer(state, {
      type: "PATCH_QUESTION_FIELD",
      questionId: "q-1",
      field: "number",
      value: "9",
    });
    expect(next.questions["q-1"]?.number).toBe("9");
    expect(next.dirtyQuestionIds.has("q-1")).toBe(true);
  });

  it("ADD_REGION 的载荷走到 reducer 后真的多出第二段框", () => {
    const base = initReviewState(editorPayload());
    expect(base.questions["q-1"]?.regions).toHaveLength(0);

    const once = reviewReducer(base, { type: "ADD_REGION", questionId: "q-1", pageNumber: 1 });
    expect(once.questions["q-1"]?.regions).toHaveLength(1);

    const twice = reviewReducer(once, { type: "ADD_REGION", questionId: "q-1", pageNumber: 2 });
    const regions = twice.questions["q-1"]!.regions;
    expect(regions.map((region) => region.pageNumber)).toEqual([1, 2]);
    // 第二段有它自己的默认框（`defaultRegionBBox`），不是把第一段复制了一份。
    expect(regions[1]!.bbox).not.toEqual(regions[0]!.bbox);
  });
});

/** 最小可注水载荷——只为了给上面那条 reducer 锚点一条真实的题目。 */
function editorPayload() {
  return {
    document: {
      id: "doc-1",
      name: "x.pdf",
      mimeType: "application/pdf",
      pageCount: 1,
      status: "reviewing" as const,
      contentKind: "with_answers" as const,
      error: null,
      grade: "高三",
      subject: "数学",
      sourceExamType: null,
      sourceRegion: null,
      sourceSchool: null,
      sourceTextbook: null,
      sourceYear: 2020,
    },
    pages: [],
    sections: [
      {
        id: "s-1",
        label: "一、选择题",
        subject: "数学",
        ordinal: 0,
        isQuestionSection: true,
        subjectNeedsReview: false,
        pageFrom: null,
        pageTo: null,
        missingNumbers: [],
        questions: [
          {
            id: "q-1",
            documentId: "doc-1",
            sectionId: "s-1",
            folderId: null,
            visibility: "private" as const,
            number: "1",
            type: "single" as const,
            stem: "题干",
            options: null,
            answer: "A",
            answerSource: null,
            answerStatus: "present" as const,
            analysis: "",
            score: 5,
            pageNumber: 1,
            bbox: REGION,
            regions: [],
            assets: [],
            tags: [],
            status: "pending" as const,
            needsHumanReview: false,
            confidence: 0.9,
            agreement: "both_agree" as const,
            fieldDiff: [],
            sources: [],
            mergeOptOut: false,
          },
        ],
      },
    ],
    reviewReady: true,
    integrityFailure: null,
    sectionWarnings: [],
    stats: {
      autoIngestCount: 0,
      conflictCount: 0,
      pendingCount: 1,
      questionCount: 1,
      textOnlyCount: 0,
      visionOnlyCount: 0,
      visionSingleCount: 0,
    },
  };
}

// ---------------------------------------------------------------------------
// docs/rebuild/10d §二.5（编辑器简化）与 §四（AI 标签 / AI 建议）
// ---------------------------------------------------------------------------

function fold(key: string): HTMLDetailsElement {
  const element = container.querySelector<HTMLDetailsElement>(`details[data-disclosure="${key}"]`);
  if (!element) throw new Error(`找不到折叠块 ${key}`);
  return element;
}

async function flushAsync() {
  for (let turn = 0; turn < 8; turn += 1) {
    await act(async () => {
      await Promise.resolve();
    });
  }
}

function jsonReply(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

async function mountWithDocument(question: ReviewQuestion, dispatch: (action: ReviewAction) => void) {
  await act(async () => {
    root.render(
      createElement(
        UiQueryProviders,
        { client: queryClient },
        createElement(QuestionEditor, {
          question,
          section: SECTION,
          sections: [SECTION, OTHER_SECTION],
          grade: "高三",
          dispatch,
          documentId: "doc-1",
          ...BOX_CONTEXT,
        }),
      ),
    );
  });
}

describe("QuestionEditor · 10d 简化", () => {
  it("默认只摊开题号/题型/分节/题干/选项/答案/分值/标签；解析与框选范围收进折叠", async () => {
    await mount(makeQuestion());

    for (const label of ["题号", "分值", "题型", "所属分节", "题干", "答案"]) {
      const control = container.querySelector(`[aria-label="${label}"]`)!;
      expect(control.closest("details")).toBeNull();
    }
    expect(container.querySelector(".option-editor")!.closest("details")).toBeNull();
    expect(container.querySelector(".tag-editor")!.closest("details")).toBeNull();

    expect(fold("analysis").open).toBe(false);
    expect(fold("analysis").contains(container.querySelector('textarea[aria-label="解析"]'))).toBe(true);
    expect(fold("regions").open).toBe(false);
    expect(fold("regions").querySelector(".cross-page-regions")).not.toBeNull();
    expect(fold("regions").querySelector("summary")!.textContent).toContain("共 2 段");
  });

  it("本题在解析上有差异 → 解析默认展开；一段框都没有 → 框选范围默认展开（补框入口可见）", async () => {
    await mount(
      makeQuestion({
        regions: [],
        fieldDiffs: [
          { field: "analysis", textValue: "文字层解析", visionValue: "视觉解析", similarity: 0.3, suspicious: false, resolution: null },
        ],
      }),
    );
    expect(fold("analysis").open).toBe(true);
    expect(fold("regions").open).toBe(true);
    expect(fold("regions").querySelector("[data-add-region]")).not.toBeNull();
  });

  it("开合不跨题记忆：换一道题回到它自己的默认", async () => {
    await mount(makeQuestion());
    const first = fold("analysis");
    await act(async () => {
      first.open = true;
      first.dispatchEvent(new Event("toggle"));
    });
    expect(fold("analysis").open).toBe(true);

    await mount(makeQuestion({ id: "q-2", number: "2" }));
    expect(fold("analysis")).not.toBe(first);
    expect(fold("analysis").open).toBe(false);
  });
});

describe("QuestionEditor · 10d §四 AI 标签与 AI 建议", () => {
  const SUGGESTIONS = [
    { id: "sg-1", name: "不等式", confidence: 0.64, reason: "题干出现 ≥" },
    { id: "sg-2", name: "数列", confidence: 0.41, reason: "" },
  ];

  it("自动挂上的标签带「自动」角标，教师挂的没有（09b §六：界面不写「AI」）", async () => {
    await mount(makeQuestion({ tags: ["几何", "函数"], aiTagNames: ["函数"] }));
    const chips = Array.from(container.querySelectorAll<HTMLButtonElement>(".tag-list button"));
    const ai = chips.find((chip) => chip.textContent!.includes("函数"))!;
    const manual = chips.find((chip) => chip.textContent!.includes("几何"))!;
    expect(ai.dataset.tagSource).toBe("ai");
    expect(ai.querySelector(".tag-ai-marker")!.textContent).toBe("自动");
    expect(manual.dataset.tagSource).toBe("manual");
    expect(manual.querySelector(".tag-ai-marker")).toBeNull();
  });

  it("「AI 建议」逐条显示名字与置信度；没有建议时整块不渲染", async () => {
    await mount(makeQuestion());
    expect(container.querySelector("[data-tag-ai-suggestions]")).toBeNull();

    await mount(makeQuestion({ tagSuggestions: SUGGESTIONS }));
    const chips = Array.from(container.querySelectorAll<HTMLElement>(".tag-ai-chip"));
    expect(chips.map((chip) => chip.dataset.suggestionId)).toEqual(["sg-1", "sg-2"]);
    expect(chips[0]!.querySelector("b")!.textContent).toBe("不等式");
    expect(chips[0]!.querySelector("small")!.textContent).toBe("64%");
    expect(chips[0]!.title).toBe("题干出现 ≥");
    // 与目录候选（.tag-suggestions）是两回事。
    expect(chips[0]!.closest(".tag-suggestions")).toBeNull();
  });

  it("采纳：POST …/accept，用回执替换整题标签、移掉这条建议，并失效审核组合", async () => {
    const accepted = [
      { id: "t-1", name: "几何", source: "manual" },
      { id: "t-5", name: "不等式", source: "manual" },
    ];
    fetchMock.mockImplementation(async (url: string, init: RequestInit = {}) => {
      if (String(url).endsWith("/tag-suggestions/sg-1/accept") && init.method === "POST") return jsonReply(accepted);
      return jsonReply([TENANT_TAG]);
    });
    const invalidate = vi.spyOn(queryClient, "invalidateQueries");
    const dispatch = vi.fn();
    await mountWithDocument(makeQuestion({ tags: ["几何"], tagSuggestions: SUGGESTIONS }), dispatch);

    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-suggestion-id="sg-1"] [data-suggestion-accept]')!.click();
    });
    await flushAsync();

    const call = fetchMock.mock.calls.find((item) => String(item[0]).includes("/tag-suggestions/"))!;
    expect(call[0]).toBe("/api/questions/q-1/tag-suggestions/sg-1/accept");
    expect((call[1] as RequestInit).method).toBe("POST");
    expect(dispatch).toHaveBeenCalledWith({ type: "APPLY_SERVER_TAGS", questionId: "q-1", tags: accepted });
    expect(dispatch).toHaveBeenCalledWith({ type: "REMOVE_TAG_SUGGESTION", questionId: "q-1", suggestionId: "sg-1" });
    expect(invalidate).toHaveBeenCalledWith({ queryKey: qk.documentReview("doc-1") });
    expect(invalidate).toHaveBeenCalledWith({ queryKey: qk.tags() });
  });

  it("忽略：DELETE …/tag-suggestions/{id}，成功后移掉这条建议，不动题上的标签", async () => {
    fetchMock.mockImplementation(async (url: string, init: RequestInit = {}) => {
      if (String(url).endsWith("/tag-suggestions/sg-2") && init.method === "DELETE") {
        return new Response(null, { status: 204 });
      }
      return jsonReply([TENANT_TAG]);
    });
    const dispatch = vi.fn();
    await mountWithDocument(makeQuestion({ tagSuggestions: SUGGESTIONS }), dispatch);

    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-suggestion-id="sg-2"] [data-suggestion-dismiss]')!.click();
    });
    await flushAsync();

    const call = fetchMock.mock.calls.find((item) => String(item[0]).includes("/tag-suggestions/"))!;
    expect(call[0]).toBe("/api/questions/q-1/tag-suggestions/sg-2");
    expect((call[1] as RequestInit).method).toBe("DELETE");
    expect(dispatch).toHaveBeenCalledWith({ type: "REMOVE_TAG_SUGGESTION", questionId: "q-1", suggestionId: "sg-2" });
    expect(dispatch).not.toHaveBeenCalledWith(expect.objectContaining({ type: "APPLY_SERVER_TAGS" }));
    expect(dispatch).not.toHaveBeenCalledWith(expect.objectContaining({ type: "REMOVE_TAG" }));
  });

  it("采纳失败：说出错误、建议原样留着（再点即重试），不改本地标签", async () => {
    fetchMock.mockImplementation(async (url: string) => {
      if (String(url).includes("/tag-suggestions/")) {
        return jsonReply(
          {
            type: "about:blank",
            title: "not_found",
            status: 404,
            code: "not_found",
            detail: "这条建议已经不存在",
            instance: "/questions/q-1/tag-suggestions/sg-1/accept",
            requestId: "req-1",
            retryable: false,
            extra: {},
          },
          404,
        );
      }
      return jsonReply([TENANT_TAG]);
    });
    const dispatch = vi.fn();
    await mountWithDocument(makeQuestion({ tagSuggestions: SUGGESTIONS }), dispatch);

    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-suggestion-id="sg-1"] [data-suggestion-accept]')!.click();
    });
    await flushAsync();

    expect(container.querySelector("[data-tag-suggestion-error]")!.textContent).toContain("这条建议已经不存在");
    expect(dispatch).not.toHaveBeenCalled();
    expect(container.querySelector('[data-suggestion-id="sg-1"]')).not.toBeNull();
    // 错误只挂在出错的那道题上：换一道题就不再显示。
    await mountWithDocument(makeQuestion({ id: "q-2", number: "2", tagSuggestions: SUGGESTIONS }), dispatch);
    expect(container.querySelector("[data-tag-suggestion-error]")).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// docs/rebuild/10e §四.4：答案区的增删选与数字微调
// ---------------------------------------------------------------------------

const ANSWER_REGION = {
  id: "answer:q-1:1",
  pageNumber: 1,
  bbox: { x: 8, y: 46, width: 84, height: 10 },
  source: "auto_text" as const,
};

async function mountAnswerEditor(
  question: ReviewQuestion,
  dispatch: (action: ReviewAction) => void,
  boxMode: "region" | "asset" | "answer" = "region",
) {
  await act(async () => {
    root.render(
      createElement(
        UiQueryProviders,
        { client: queryClient },
        createElement(QuestionEditor, {
          question,
          section: SECTION,
          sections: [SECTION, OTHER_SECTION],
          grade: "高三",
          dispatch,
          pageNumbers: [1, 2, 3],
          currentPage: 1,
          boxMode,
          selectedAssetId: null,
        }),
      ),
    );
  });
}

describe("QuestionEditor · 10e 答案区", () => {
  it("没有答案区：给「添加答案区」，派发 ADD_ANSWER_REGION（落在哪一页由 reducer 定）", async () => {
    const dispatch = vi.fn();
    await mountAnswerEditor(makeQuestion(), dispatch);
    const add = container.querySelector<HTMLButtonElement>("[data-add-answer-region]")!;
    expect(add.textContent).toContain("添加答案区");
    await act(async () => {
      add.click();
    });
    expect(dispatch).toHaveBeenCalledWith({ type: "ADD_ANSWER_REGION", questionId: "q-1" });
  });

  it("有答案区：每页一枚标签——点＝选中那块（SELECT_ANSWER_BOX），×＝删掉它；不再给「添加答案区」", async () => {
    const dispatch = vi.fn();
    await mountAnswerEditor(makeQuestion({ answerRegions: [ANSWER_REGION] }), dispatch);
    expect(container.querySelector("[data-add-answer-region]")).toBeNull();
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-answer-chip="1"]')!.click();
    });
    expect(dispatch).toHaveBeenCalledWith({ type: "SELECT_ANSWER_BOX", questionId: "q-1", pageNumber: 1 });
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-answer-remove="1"]')!.click();
    });
    expect(dispatch).toHaveBeenCalledWith({ type: "REMOVE_ANSWER_REGION", questionId: "q-1", pageNumber: 1 });
  });

  it("答案区模式下数字输入改的是答案区：派发与拖拽同一个 PATCH_ANSWER_BOX，钳制规则同题框", async () => {
    const dispatch = vi.fn();
    await mountAnswerEditor(makeQuestion({ answerRegions: [ANSWER_REGION] }), dispatch, "answer");
    expect(container.querySelector(".answer-region-chip")!.classList.contains("active")).toBe(true);
    expect(container.querySelector("[data-bbox-target]")!.textContent).toContain("第 1 页答案区（百分比）");
    const y = container.querySelector<HTMLInputElement>('input[aria-label="框选 Y"]')!;
    expect(y.value).toBe("46.0");
    await act(async () => {
      setInputValue.call(y, "200");
      y.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(dispatch).toHaveBeenCalledWith({
      type: "PATCH_ANSWER_BOX",
      questionId: "q-1",
      pageNumber: 1,
      box: { x: 8, y: 90, width: 84, height: 10 },
    });
    expect(dispatch.mock.calls.some(([action]) => (action as ReviewAction).type === "PATCH_BOX")).toBe(false);
  });
});
