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
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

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
      { id: "r-1", pageId: "p-1", pageNumber: 1, bbox: REGION, position: 0 },
      { id: "r-2", pageId: "p-2", pageNumber: 2, bbox: REGION, position: 1 },
    ],
    assets: [],
    tags: [],
    status: "pending",
    needsHumanReview: false,
    confidence: 0.9,
    consistency: "both_agree",
    fieldDiffs: [],
    ...over,
  };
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
      QueryClientProvider,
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

    const select = container.querySelector<HTMLSelectElement>('select[aria-label="所属分节"]')!;
    const setSelectValue = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")!.set!;
    await act(async () => {
      setSelectValue.call(select, "s-2");
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });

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
