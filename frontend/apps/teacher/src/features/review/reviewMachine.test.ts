/**
 * `reviewMachine.ts` —— 逐 action 覆盖（docs/plan/10 §3.2 的动作清单）与 docs/plan/10 §3.10
 * 点名的三处「必须单测钉死」的规则：
 *
 * 1. 两个脏集合**每次变更返回新 `Set` 实例**，绝不原地修改（`describe("脏集合实例不变式")`）。
 * 2. `MERGE_SERVER_QUESTIONS` **跳过 `dirtyQuestionIds` 里的题目**——SSE 刷新不得吃掉未保存的编辑。
 * 3. `HYDRATE` 的两处命名接缝：`agreement → consistency`、`section_warnings → sectionGaps`。
 *
 * 夹具全部按生成的 wire 形状搭（`components["schemas"][...]`），不手抄结构；`ASSIGN_OPTION_LETTERS`
 * 用 08b §4.4 的真实黄金坐标（`docs/pdf_test/2020答案.pdf` 第 2 页）换算成百分比后的值。
 */
import { describe, expect, it } from "vitest";

import type { components } from "@jianti/api-client";

import {
  DEFAULT_ZOOM,
  OPTION_LETTERS,
  ZOOM_MAX,
  ZOOM_MIN,
  assetsForPage,
  consistencyCounts,
  createEmptyReviewState,
  defaultRegionBBox,
  initReviewState,
  questionsBySection,
  reviewReducer,
  sortQuestionsByConsistency,
  unresolvedFieldDiffs,
  type ReviewAction,
  type ReviewDocumentPayload,
  type ReviewQuestion,
  type ReviewRegion,
  type ReviewState,
} from "./reviewMachine";

type WireQ = components["schemas"]["QuestionReviewOut"];
type WireSection = components["schemas"]["DocumentSectionReviewOut"];
type WirePage = components["schemas"]["ReviewPageOut"];
type WireAsset = components["schemas"]["QuestionAssetOut"];
type WireRegion = components["schemas"]["QuestionRegionOut"];
type WireTag = components["schemas"]["TagOut"];
type DocumentOut = components["schemas"]["DocumentOut"];
type Payload = ReviewDocumentPayload;

// ---------------------------------------------------------------------------
// 夹具
// ---------------------------------------------------------------------------

const DOC: DocumentOut = {
  id: "doc-1",
  name: "2020年数学.pdf",
  mimeType: "application/pdf",
  pageCount: 2,
  status: "reviewing",
  contentKind: "with_answers",
  error: null,
  grade: "高三",
  subject: "数学",
  sourceExamType: "一模",
  sourceRegion: "北京",
  sourceSchool: "某某中学",
  sourceTextbook: "人教版",
  sourceYear: 2020,
};

function wirePage(id: string, pageNumber: number): WirePage {
  return {
    id,
    pageNumber,
    width: 700,
    height: 1000,
    imageUrl: `https://minio.local/${id}.jpg`,
    status: "ready",
  };
}

const PAGES: WirePage[] = [wirePage("p-1", 1), wirePage("p-2", 2)];

function wireRegion(overrides: Partial<WireRegion> & { id: string; pageNumber: number }): WireRegion {
  return {
    pageId: overrides.pageNumber === 1 ? "p-1" : "p-2",
    position: 0,
    bbox: { x: 8, y: 8, width: 84, height: 36 },
    ...overrides,
  };
}

function wireAsset(
  overrides: Partial<WireAsset> & { id: string; bbox: WireAsset["bbox"] },
): WireAsset {
  return {
    createdAt: "2026-01-01T00:00:00Z",
    cropKey: null,
    imageUrl: `https://minio.local/${overrides.id}.jpg`,
    kind: "figure",
    label: "",
    nativeHeight: null,
    nativeWidth: null,
    optionKey: null,
    pageId: "p-1",
    position: 0,
    role: "question",
    source: "rendered_crop",
    sourceKey: null,
    ...overrides,
  };
}

/**
 * 08b §4.4 的黄金坐标 —— `docs/pdf_test/2020答案.pdf` 第 2 页（原生 pt、原点左下）：
 *
 *   img_p1_2 x=86 y=460 71×46   → 百分比 y=39.841  ← 视觉最上，选项 A
 *   img_p1_3 x=86 y=408 54×52   → 百分比 y=45.328  ← B
 *   img_p1_4 x=86 y=350 89×58   → 百分比 y=51.510  ← C
 *   img_p1_5 x=86 y=291 74×60   → 百分比 y=58.386  ← D
 *
 * 换算公式见 `pdf/coords.ts::toPercentBox`；数值由 `extractImages` 跑真实 PDF 得到。
 * 注意两套坐标的方向：原生 y 升序 = 视觉自下而上，换算到左上原点后视觉自上而下，
 * 所以「按 bbox.y 降序（原生）」与「按 bbox.y 升序（百分比）」是同一件事——实现取后者。
 */
const GOLDEN_OPTIONS = [
  { id: "a-opt-2", y: 39.841, h: 5.487 }, // 原生 y=460
  { id: "a-opt-3", y: 45.328, h: 6.182 }, // 原生 y=408
  { id: "a-opt-4", y: 51.51, h: 6.876 }, // 原生 y=350
  { id: "a-opt-5", y: 58.386, h: 7.085 }, // 原生 y=291
];

function wireQuestion(overrides: Partial<WireQ> & { id: string; sectionId: string }): WireQ {
  const base: Omit<WireQ, "id" | "sectionId"> = {
    agreement: "both_agree",
    analysis: "",
    answer: "",
    answerSource: "original",
    answerStatus: "present",
    assets: [],
    bbox: { x: 8, y: 8, width: 84, height: 36 },
    confidence: 0.9,
    documentId: "doc-1",
    fieldDiff: [],
    folderId: null,
    needsHumanReview: false,
    number: "1",
    options: null,
    pageNumber: 1,
    regions: [],
    score: 5,
    status: "pending",
    stem: "题干",
    tags: [],
    type: "single",
    visibility: "private",
  };
  return { ...base, ...overrides };
}

function wireSection(overrides: Partial<WireSection> & { id: string }): WireSection {
  const defaults: Omit<WireSection, "id"> = {
    isQuestionSection: true,
    label: `第 ${overrides.id} 节`,
    missingNumbers: [],
    ordinal: 1,
    pageFrom: 1,
    pageTo: 1,
    questions: [],
    subject: null,
  };
  return { ...defaults, ...overrides, id: overrides.id };
}

function makePayload(overrides?: Partial<Payload>): Payload {
  return {
    document: DOC,
    integrityFailure: null,
    pages: PAGES,
    reviewReady: true,
    sectionWarnings: [],
    sections: [],
    stats: {
      autoIngestCount: 1,
      conflictCount: 1,
      pendingCount: 2,
      questionCount: 4,
      textOnlyCount: 0,
      visionOnlyCount: 1,
      visionSingleCount: 0,
    },
    ...overrides,
  };
}

/**
 * 主夹具：3 个分节、4 道题。
 *
 * - s-1「一、选择题」：q-1（conflict，2 条差异行，4 张黄金坐标选项图 + 1 张题干图 + 1 张未知页图）、
 *   q-2（both_agree，已 approved）
 * - s-2「二、填空题」：q-3（vision_only，跨页 region，wire 顺序故意颠倒）、
 *   q-4（无 variant 行，needs_attention）
 * - s-3「三、解答题」：空节（测空组渲染 + 允许开启「题目节」开关）
 */
function basePayload(): Payload {
  const optAssets: WireAsset[] = GOLDEN_OPTIONS.map((option, index) =>
    wireAsset({
      id: option.id,
      bbox: { x: 14.408, y: option.y, width: 11.893, height: option.h },
      position: index,
      role: "question",
    }),
  );
  const q1 = wireQuestion({
    id: "q-1",
    sectionId: "s-1",
    number: "1",
    agreement: "conflict",
    stem: "视觉题干",
    answer: "B",
    pageNumber: 1,
    tags: [{ id: "t-1", name: "几何" } as WireTag],
    regions: [wireRegion({ id: "r-1a", pageNumber: 1 })],
    assets: [
      wireAsset({
        id: "a-stem",
        bbox: { x: 12.344, y: 8.445, width: 33.124, height: 15.975 },
        role: "question",
      }),
      ...optAssets,
      wireAsset({
        id: "a-orphan",
        bbox: { x: 1, y: 1, width: 10, height: 10 },
        pageId: "p-unknown",
      }),
    ],
    fieldDiff: [
      { field: "stem", textValue: "文字层题干", visionValue: "视觉题干", similarity: 0.4 },
      { field: "answer", textValue: "B", visionValue: "C", similarity: null },
    ],
  });
  const q2 = wireQuestion({
    id: "q-2",
    sectionId: "s-1",
    number: "2",
    status: "approved",
    stem: "第二题题干",
  });
  const q3 = wireQuestion({
    id: "q-3",
    sectionId: "s-2",
    number: "3",
    agreement: "vision_only",
    pageNumber: 2,
    // wire 顺序故意把第 2 页放前面：hydrate 必须按 pageNumber 排序后取 regions[0] 作主页。
    regions: [
      wireRegion({ id: "r-3b", pageNumber: 2, position: 1, bbox: { x: 5, y: 50, width: 80, height: 30 } }),
      wireRegion({ id: "r-3a", pageNumber: 1, position: 0, bbox: { x: 4, y: 60, width: 80, height: 25 } }),
    ],
  });
  const q4 = wireQuestion({
    id: "q-4",
    sectionId: "s-2",
    number: "4",
    agreement: null,
    status: "needs_attention",
    needsHumanReview: true,
    pageNumber: 2,
  });
  return makePayload({
    sectionWarnings: [{ sectionId: "s-2", missingNumbers: [5, 6] }],
    sections: [
      wireSection({ id: "s-1", label: "一、选择题", ordinal: 1, questions: [q1, q2] }),
      wireSection({
        id: "s-2",
        label: "二、填空题",
        ordinal: 2,
        pageFrom: 2,
        pageTo: 2,
        questions: [q3, q4],
      }),
      wireSection({
        id: "s-3",
        label: "三、解答题",
        ordinal: 3,
        isQuestionSection: false,
        pageFrom: null,
        pageTo: null,
      }),
    ],
  });
}

const HYDRATED = initReviewState(basePayload());

function q(state: ReviewState, id: string): ReviewQuestion {
  const found = state.questions[id];
  if (!found) throw new Error(`夹具里没有题目 ${id}`);
  return found;
}

function assetOf(state: ReviewState, questionId: string, assetId: string) {
  const found = q(state, questionId).assets.find((asset) => asset.id === assetId);
  if (!found) throw new Error(`题目 ${questionId} 没有资产 ${assetId}`);
  return found;
}

function regionOn(state: ReviewState, questionId: string, pageNumber: number): ReviewRegion {
  const found = q(state, questionId).regions.find((region) => region.pageNumber === pageNumber);
  if (!found) throw new Error(`题目 ${questionId} 第 ${pageNumber} 页没有分段`);
  return found;
}

function run(state: ReviewState, action: ReviewAction): ReviewState {
  return reviewReducer(state, action);
}

/** 断言：变更后脏集合是新实例，且旧实例仍保持 `prevContents`（证明不是原地修改）。 */
function expectFreshSet(
  prev: ReadonlySet<string>,
  next: ReadonlySet<string>,
  prevContents: string[] = [],
) {
  expect(next).not.toBe(prev);
  expect([...prev]).toEqual(prevContents);
}

// ---------------------------------------------------------------------------
// hydrate：命名接缝与形状
// ---------------------------------------------------------------------------

describe("HYDRATE / initReviewState", () => {
  it("agreement → consistency（接缝 #8）", () => {
    expect(q(HYDRATED, "q-1").consistency).toBe("conflict");
    expect(q(HYDRATED, "q-2").consistency).toBe("both_agree");
    expect(q(HYDRATED, "q-3").consistency).toBe("vision_only");
    expect(q(HYDRATED, "q-4").consistency).toBeNull();
  });

  it("section_warnings → sectionGaps（接缝 #9）", () => {
    expect(HYDRATED.sectionGaps).toEqual([{ sectionId: "s-2", missingNumbers: [5, 6] }]);
    // 载荷里的原字段名不再出现在内部状态上。
    expect(Object.prototype.hasOwnProperty.call(HYDRATED, "sectionWarnings")).toBe(false);
  });

  it("map + order 结构：分节、题目、页面都按服务端顺序建索引", () => {
    expect(HYDRATED.sectionOrder).toEqual(["s-1", "s-2", "s-3"]);
    expect(HYDRATED.questionOrder).toEqual(["q-1", "q-2", "q-3", "q-4"]);
    expect(HYDRATED.pageOrder).toEqual(["p-1", "p-2"]);
    expect(HYDRATED.sections["s-1"]?.label).toBe("一、选择题");
    expect(HYDRATED.pages["p-2"]?.pageNumber).toBe(2);
  });

  it("默认视图状态：选中第一题、翻到它的页、默认缩放、region 模式、拖拽为空、脏集合为空", () => {
    expect(HYDRATED.selectedQuestionId).toBe("q-1");
    expect(HYDRATED.currentPage).toBe(1);
    expect(HYDRATED.zoom).toBe(DEFAULT_ZOOM);
    expect(HYDRATED.boxMode).toBe("region");
    expect(HYDRATED.selectedAssetId).toBeNull();
    expect(HYDRATED.drag).toBeNull();
    expect(HYDRATED.dirtyQuestionIds.size).toBe(0);
    expect(HYDRATED.adjustedQuestionIds.size).toBe(0);
    expect(HYDRATED.reviewReady).toBe(true);
    expect(HYDRATED.integrityFailure).toBeNull();
  });

  it("题目的 regions 按页码排序，page/bbox 取 regions[0]（wire 顺序颠倒也要正确）", () => {
    const q3 = q(HYDRATED, "q-3");
    expect(q3.regions.map((region) => region.id)).toEqual(["r-3a", "r-3b"]);
    expect(q3.page).toBe(1);
    expect(q3.bbox).toEqual({ x: 4, y: 60, width: 80, height: 25 });
  });

  it("无 regions 的题目退回线上 pageNumber/bbox", () => {
    expect(q(HYDRATED, "q-4").page).toBe(2);
    expect(q(HYDRATED, "q-4").bbox).toEqual({ x: 8, y: 8, width: 84, height: 36 });
  });

  it("资产的页码由 pageId 经 pages 索引解出；未知 pageId 落 null", () => {
    expect(assetOf(HYDRATED, "q-1", "a-stem").page).toBe(1);
    expect(assetOf(HYDRATED, "q-1", "a-orphan").page).toBeNull();
    expect(assetOf(HYDRATED, "q-1", "a-orphan").url).toBe("https://minio.local/a-orphan.jpg");
  });

  it("tags 拍平成名字列表；fieldDiff 带上 resolution: null", () => {
    expect(q(HYDRATED, "q-1").tags).toEqual(["几何"]);
    expect(q(HYDRATED, "q-1").fieldDiffs).toHaveLength(2);
    expect(q(HYDRATED, "q-1").fieldDiffs[0]).toEqual({
      field: "stem",
      textValue: "文字层题干",
      visionValue: "视觉题干",
      similarity: 0.4,
      resolution: null,
    });
  });

  it("documentMetaDraft 从 document 投影，年份转字符串", () => {
    expect(HYDRATED.documentMetaDraft).toEqual({
      subject: "数学",
      grade: "高三",
      year: "2020",
      examType: "一模",
      region: "北京",
      textbook: "人教版",
      school: "某某中学",
    });
  });

  it("stats 原样带入", () => {
    expect(HYDRATED.stats.questionCount).toBe(4);
    expect(HYDRATED.stats.conflictCount).toBe(1);
  });

  it("空载荷（无分节）不炸，选中为 null、页面退回第 1 页", () => {
    const empty = initReviewState(makePayload({ sections: [], pages: [] }));
    expect(empty.selectedQuestionId).toBeNull();
    expect(empty.currentPage).toBe(1);
    expect(empty.questionOrder).toEqual([]);
  });

  it("同一分节里重复出现的题目只入一次", () => {
    const dup = wireQuestion({ id: "q-dup", sectionId: "s-1", number: "9" });
    const state = initReviewState(
      makePayload({
        sections: [
          wireSection({ id: "s-1", questions: [dup, dup] }),
          wireSection({ id: "s-2", ordinal: 2, questions: [dup] }),
        ],
      }),
    );
    expect(state.questionOrder).toEqual(["q-dup"]);
  });
});

// ---------------------------------------------------------------------------
// 脏集合实例不变式（docs/plan/10 §3.2 硬规则）
// ---------------------------------------------------------------------------

describe("脏集合实例不变式", () => {
  it("MARK_QUESTION_DIRTY：新 Set 实例，旧实例保持原样（不是被原地 add）", () => {
    const before = HYDRATED.dirtyQuestionIds;
    const next = run(HYDRATED, { type: "MARK_QUESTION_DIRTY", questionId: "q-1" });
    expectFreshSet(before, next.dirtyQuestionIds);
    expect(next.dirtyQuestionIds.has("q-1")).toBe(true);
  });

  it("PATCH_QUESTION_FIELD 也换新实例（每条写路径都走同一个 withState）", () => {
    const before = HYDRATED.dirtyQuestionIds;
    const next = run(HYDRATED, {
      type: "PATCH_QUESTION_FIELD",
      questionId: "q-1",
      field: "stem",
      value: "改过的题干",
    });
    expectFreshSet(before, next.dirtyQuestionIds);
    expect([...next.dirtyQuestionIds]).toEqual(["q-1"]);
  });

  it("未被改动的另一路集合同样是新实例（adjusted 绝不会与 dirty 共享引用）", () => {
    const next = run(HYDRATED, { type: "MARK_QUESTION_DIRTY", questionId: "q-1" });
    expect(next.adjustedQuestionIds).not.toBe(HYDRATED.adjustedQuestionIds);
    expect(assetOf(next, "q-1", "a-stem")).toBe(assetOf(HYDRATED, "q-1", "a-stem"));
  });

  it("ADD_REGION 同时标脏两路，且两路都是新实例", () => {
    const next = run(HYDRATED, { type: "ADD_REGION", questionId: "q-2", pageNumber: 1 });
    expectFreshSet(HYDRATED.dirtyQuestionIds, next.dirtyQuestionIds);
    expectFreshSet(HYDRATED.adjustedQuestionIds, next.adjustedQuestionIds);
    expect(next.dirtyQuestionIds.has("q-2")).toBe(true);
    expect(next.adjustedQuestionIds.has("q-2")).toBe(true);
  });

  it("CLEAR_DIRTY_FLAGS 从两路移除，且两路都是新实例", () => {
    const dirty = run(HYDRATED, { type: "ADD_REGION", questionId: "q-2", pageNumber: 1 });
    const cleared = run(dirty, { type: "CLEAR_DIRTY_FLAGS", questionIds: ["q-2"] });
    expectFreshSet(dirty.dirtyQuestionIds, cleared.dirtyQuestionIds, ["q-2"]);
    expectFreshSet(dirty.adjustedQuestionIds, cleared.adjustedQuestionIds, ["q-2"]);
    expect(cleared.dirtyQuestionIds.size).toBe(0);
    expect(cleared.adjustedQuestionIds.size).toBe(0);
  });

  it("真正的空操作返回原 state（身份不变），不制造假的「已变更」", () => {
    const same = run(HYDRATED, { type: "MARK_QUESTION_DIRTY", questionId: "no-such-question" });
    expect(same).toBe(HYDRATED);
    const sameTag = run(HYDRATED, { type: "ADD_TAG", questionId: "q-1", tag: "几何" });
    expect(sameTag).toBe(HYDRATED);
  });
});

// ---------------------------------------------------------------------------
// MERGE_SERVER_QUESTIONS：跳过脏题
// ---------------------------------------------------------------------------

describe("MERGE_SERVER_QUESTIONS", () => {
  it("跳过 dirtyQuestionIds 里的题目——本地未保存的编辑不被 SSE 刷新覆盖", () => {
    const edited = run(HYDRATED, {
      type: "PATCH_QUESTION_FIELD",
      questionId: "q-1",
      field: "stem",
      value: "教师改的题干",
    });
    const serverPayload = basePayload();
    const serverSections = serverPayload.sections.map((section) => ({
      ...section,
      questions: section.questions.map((question) =>
        question.id === "q-1"
          ? { ...question, stem: "服务端重新解析后的题干" }
          : question.id === "q-2"
            ? { ...question, stem: "服务端更新的第二题" }
            : question,
      ),
    }));

    const merged = run(edited, {
      type: "MERGE_SERVER_QUESTIONS",
      payload: { ...serverPayload, sections: serverSections },
    });

    expect(q(merged, "q-1").stem).toBe("教师改的题干");
    expect(merged.dirtyQuestionIds.has("q-1")).toBe(true);
    // 干净的题目照常接受服务端版本。
    expect(q(merged, "q-2").stem).toBe("服务端更新的第二题");
    expect(merged.dirtyQuestionIds.has("q-2")).toBe(false);
  });

  it("脏题保留后仍留在它所属的分节里（questionsBySection 分组正确）", () => {
    const edited = run(HYDRATED, {
      type: "PATCH_QUESTION_FIELD",
      questionId: "q-3",
      field: "answer",
      value: "答案",
    });
    const merged = run(edited, { type: "MERGE_SERVER_QUESTIONS", payload: basePayload() });
    const groups = questionsBySection(merged);
    const s2 = groups.find((group) => group.section.id === "s-2");
    expect(s2?.questions.map((item) => item.id)).toEqual(["q-3", "q-4"]);
    expect(q(merged, "q-3").answer).toBe("答案");
  });

  it("本地脏、服务端已不再返回的题目被保留（不丢未保存编辑）", () => {
    const edited = run(HYDRATED, {
      type: "PATCH_QUESTION_FIELD",
      questionId: "q-4",
      field: "stem",
      value: "本地补的题干",
    });
    const serverPayload = basePayload();
    const withoutQ4 = serverPayload.sections.map((section) =>
      section.id === "s-2"
        ? { ...section, questions: section.questions.filter((question) => question.id !== "q-4") }
        : section,
    );
    const merged = run(edited, {
      type: "MERGE_SERVER_QUESTIONS",
      payload: { ...serverPayload, sections: withoutQ4 },
    });
    expect(merged.questionOrder).toContain("q-4");
    expect(q(merged, "q-4").stem).toBe("本地补的题干");
  });

  it("服务端已删且本地不脏的题目被丢弃；选中的题若消失则退回第一题", () => {
    const selected = run(HYDRATED, { type: "SELECT_QUESTION", questionId: "q-4" });
    const serverPayload = basePayload();
    const withoutQ4 = serverPayload.sections.map((section) =>
      section.id === "s-2"
        ? { ...section, questions: section.questions.filter((question) => question.id !== "q-4") }
        : section,
    );
    const merged = run(selected, {
      type: "MERGE_SERVER_QUESTIONS",
      payload: { ...serverPayload, sections: withoutQ4 },
    });
    expect(merged.questions["q-4"]).toBeUndefined();
    expect(merged.selectedQuestionId).toBe("q-1");
  });

  it("合并会清掉进行中的拖拽，但已提交的框仍在", () => {
    const dragging = run(HYDRATED, {
      type: "START_DRAG",
      drag: {
        mode: "move",
        questionId: "q-1",
        targetKind: "region",
        targetId: "r-1a",
        pageNumber: 1,
        box: { x: 8, y: 8, width: 84, height: 36 },
      },
    });
    const merged = run(dragging, { type: "MERGE_SERVER_QUESTIONS", payload: basePayload() });
    expect(merged.drag).toBeNull();
    expect(merged.questionOrder).toEqual(["q-1", "q-2", "q-3", "q-4"]);
  });

  it("stats 与 sectionGaps 跟着服务端刷新", () => {
    const merged = run(HYDRATED, {
      type: "MERGE_SERVER_QUESTIONS",
      payload: makePayload({
        sections: [],
        sectionWarnings: [{ sectionId: "s-9", missingNumbers: [9] }],
        stats: {
          autoIngestCount: 0,
          conflictCount: 0,
          pendingCount: 0,
          questionCount: 0,
          textOnlyCount: 0,
          visionOnlyCount: 0,
          visionSingleCount: 0,
        },
      }),
    });
    expect(merged.sectionGaps).toEqual([{ sectionId: "s-9", missingNumbers: [9] }]);
    expect(merged.stats.questionCount).toBe(0);
    expect(merged.questionOrder).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// 选择 / 视图
// ---------------------------------------------------------------------------

describe("选择与视图", () => {
  it("SELECT_QUESTION 翻到该题的页、清掉资产选中、回到 region 模式", () => {
    const selected = run(
      run(HYDRATED, { type: "SELECT_ASSET", questionId: "q-1", assetId: "a-stem" }),
      { type: "SELECT_QUESTION", questionId: "q-4" },
    );
    expect(selected.selectedQuestionId).toBe("q-4");
    expect(selected.currentPage).toBe(2);
    expect(selected.selectedAssetId).toBeNull();
    expect(selected.boxMode).toBe("region");
  });

  it("SELECT_QUESTION 可以显式指定页码（跨页题目跳到某一段）", () => {
    const selected = run(HYDRATED, {
      type: "SELECT_QUESTION",
      questionId: "q-3",
      pageNumber: 2,
    });
    expect(selected.currentPage).toBe(2);
  });

  it("SELECT_ASSET 进入 asset 模式并翻到该资产的页", () => {
    const selected = run(HYDRATED, { type: "SELECT_ASSET", questionId: "q-1", assetId: "a-opt-2" });
    expect(selected.boxMode).toBe("asset");
    expect(selected.selectedAssetId).toBe("a-opt-2");
    expect(selected.currentPage).toBe(1);
  });

  it("未知题目/未知资产的选中动作是空操作", () => {
    expect(run(HYDRATED, { type: "SELECT_QUESTION", questionId: "nope" })).toBe(HYDRATED);
    expect(run(HYDRATED, { type: "SELECT_ASSET", questionId: "q-1", assetId: "nope" })).toBe(
      HYDRATED,
    );
  });

  it("SET_BOX_MODE 切回 region 时清掉资产选中", () => {
    const selected = run(HYDRATED, { type: "SELECT_ASSET", questionId: "q-1", assetId: "a-stem" });
    const back = run(selected, { type: "SET_BOX_MODE", mode: "region" });
    expect(back.selectedAssetId).toBeNull();
    expect(back.boxMode).toBe("region");
  });

  it("SET_ZOOM 钳在 55~120", () => {
    expect(run(HYDRATED, { type: "SET_ZOOM", zoom: 40 }).zoom).toBe(ZOOM_MIN);
    expect(run(HYDRATED, { type: "SET_ZOOM", zoom: 200 }).zoom).toBe(ZOOM_MAX);
    expect(run(HYDRATED, { type: "SET_ZOOM", zoom: 90 }).zoom).toBe(90);
  });

  it("SET_CURRENT_PAGE 直接翻页", () => {
    expect(run(HYDRATED, { type: "SET_CURRENT_PAGE", pageNumber: 2 }).currentPage).toBe(2);
  });
});

// ---------------------------------------------------------------------------
// 拖拽生命周期（指针拖拽与数值输入共用 PATCH_BOX）
// ---------------------------------------------------------------------------

describe("拖拽生命周期", () => {
  const START_BOX = { x: 8, y: 8, width: 84, height: 36 };

  it("START_DRAG 记录已提交框（起点快照刻意不在这里）", () => {
    const dragging = run(HYDRATED, {
      type: "START_DRAG",
      drag: {
        mode: "move",
        questionId: "q-1",
        targetKind: "region",
        targetId: "r-1a",
        pageNumber: 1,
        box: START_BOX,
      },
    });
    expect(dragging.drag?.box).toEqual(START_BOX);
    expect(dragging.drag?.box).not.toBe(START_BOX); // 拷贝，不与组件 ref 共享引用
    expect(dragging.drag?.mode).toBe("move");
  });

  it("PATCH_BOX（region）写回该页分段并同步题目的 page/bbox，同时标脏两路", () => {
    const dragging = run(HYDRATED, {
      type: "START_DRAG",
      drag: {
        mode: "resize",
        questionId: "q-1",
        targetKind: "region",
        targetId: "r-1a",
        pageNumber: 1,
        box: { x: 8, y: 8, width: 84, height: 36 },
      },
    });
    const next = run(dragging, { type: "PATCH_BOX", box: { x: 10, y: 12, width: 50, height: 20 } });
    expect(regionOn(next, "q-1", 1).bbox).toEqual({ x: 10, y: 12, width: 50, height: 20 });
    expect(q(next, "q-1").bbox).toEqual({ x: 10, y: 12, width: 50, height: 20 });
    expect(next.dirtyQuestionIds.has("q-1")).toBe(true);
    expect(next.adjustedQuestionIds.has("q-1")).toBe(true);
    expect(next.drag?.box).toEqual({ x: 10, y: 12, width: 50, height: 20 });
  });

  it("拖拽中主框跟着已提交框走：跨页题目改第二页时主页/主框仍取排序后的首段", () => {
    const next = run(
      run(HYDRATED, {
        type: "START_DRAG",
        drag: {
          mode: "move",
          questionId: "q-3",
          targetKind: "region",
          targetId: "r-3b",
          pageNumber: 2,
          box: { x: 5, y: 50, width: 80, height: 30 },
        },
      }),
      { type: "PATCH_BOX", box: { x: 6, y: 55, width: 80, height: 30 } },
    );
    expect(regionOn(next, "q-3", 2).bbox).toEqual({ x: 6, y: 55, width: 80, height: 30 });
    // 首段仍是第 1 页那段，所以主页/主框不变。
    expect(q(next, "q-3").page).toBe(1);
    expect(q(next, "q-3").bbox).toEqual({ x: 4, y: 60, width: 80, height: 25 });
  });

  it("PATCH_BOX（asset）写回资产框，不动 region", () => {
    const selected = run(HYDRATED, {
      type: "SELECT_ASSET",
      questionId: "q-1",
      assetId: "a-stem",
    });
    const next = run(selected, { type: "PATCH_BOX", box: { x: 20, y: 20, width: 30, height: 10 } });
    expect(assetOf(next, "q-1", "a-stem").bbox).toEqual({ x: 20, y: 20, width: 30, height: 10 });
    expect(regionOn(next, "q-1", 1).bbox).toEqual({ x: 8, y: 8, width: 84, height: 36 });
    expect(next.dirtyQuestionIds.has("q-1")).toBe(true);
  });

  it("没有题目被选中 / 该页没有分段时 PATCH_BOX 是空操作", () => {
    const nothingSelected = createEmptyReviewState(DOC);
    expect(run(nothingSelected, { type: "PATCH_BOX", box: { x: 1, y: 1, width: 1, height: 1 } })).toBe(
      nothingSelected,
    );
    // q-2 没有任何 region，且 boxMode 是 region → 返回原 state。
    const onQ2 = run(HYDRATED, { type: "SELECT_QUESTION", questionId: "q-2" });
    expect(onQ2.currentPage).toBe(1);
    expect(run(onQ2, { type: "PATCH_BOX", box: { x: 1, y: 1, width: 1, height: 1 } })).toBe(onQ2);
  });

  it("END_DRAG 清空拖拽", () => {
    const dragging = run(HYDRATED, {
      type: "START_DRAG",
      drag: {
        mode: "move",
        questionId: "q-1",
        targetKind: "region",
        targetId: "r-1a",
        pageNumber: 1,
        box: { x: 8, y: 8, width: 84, height: 36 },
      },
    });
    expect(run(dragging, { type: "END_DRAG" }).drag).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// region 管理
// ---------------------------------------------------------------------------

describe("分段（region）管理", () => {
  it("ADD_REGION 用三分支默认框（该题还没有分段 → 中上部常规框）", () => {
    const next = run(HYDRATED, { type: "ADD_REGION", questionId: "q-2", pageNumber: 1 });
    const region = regionOn(next, "q-2", 1);
    expect(region.bbox).toEqual({ x: 8, y: 8, width: 84, height: 36 });
    expect(region.id).toBe("local:q-2:1");
    expect(q(next, "q-2").page).toBe(1);
    expect(next.currentPage).toBe(1);
    expect(next.boxMode).toBe("region");
  });

  it("ADD_REGION 在首段之前扩展 → 落在页面下半部", () => {
    // q-3 已有第 1、2 页；再往「第 1 页之前」加 → 页码 0 落在首段前。
    const next = run(HYDRATED, { type: "ADD_REGION", questionId: "q-3", pageNumber: 0 });
    expect(regionOn(next, "q-3", 0).bbox).toEqual({ x: 8, y: 55, width: 84, height: 38 });
  });

  it("ADD_REGION 在末尾之后扩展 → 落在页面顶部", () => {
    const next = run(HYDRATED, { type: "ADD_REGION", questionId: "q-3", pageNumber: 3 });
    expect(regionOn(next, "q-3", 3).bbox).toEqual({ x: 8, y: 6, width: 84, height: 42 });
  });

  it("ADD_REGION 对同一页重复调用不会造出第二个分段", () => {
    const once = run(HYDRATED, { type: "ADD_REGION", questionId: "q-2", pageNumber: 1 });
    const twice = run(once, { type: "ADD_REGION", questionId: "q-2", pageNumber: 1 });
    expect(q(twice, "q-2").regions).toHaveLength(1);
    expect(twice.currentPage).toBe(1);
  });

  it("ADD_REGION 未选中题目/未知题目是空操作", () => {
    expect(run(HYDRATED, { type: "ADD_REGION", questionId: "nope", pageNumber: 1 })).toBe(HYDRATED);
  });

  it("REMOVE_REGION 删掉该页分段并把主页/主框重算到剩余首段", () => {
    const next = run(HYDRATED, { type: "REMOVE_REGION", questionId: "q-3", pageNumber: 2 });
    expect(q(next, "q-3").regions.map((region) => region.id)).toEqual(["r-3a"]);
    expect(q(next, "q-3").page).toBe(1);
    expect(q(next, "q-3").bbox).toEqual({ x: 4, y: 60, width: 80, height: 25 });
  });

  it("REMOVE_REGION 删掉最后一个分段时 regions 为空，page/bbox 保持原值（不炸）", () => {
    const next = run(HYDRATED, { type: "REMOVE_REGION", questionId: "q-1", pageNumber: 1 });
    expect(q(next, "q-1").regions).toEqual([]);
    expect(q(next, "q-1").page).toBe(1);
    expect(q(next, "q-1").bbox).toEqual({ x: 8, y: 8, width: 84, height: 36 });
    expect(next.dirtyQuestionIds.has("q-1")).toBe(true);
  });

  it("targeted：删掉不存在的页码是**真正的空操作**（返回原 state，不标脏、不产生假变更）", () => {
    // q-1 只有第 1 页的 r-1a；对第 2 页调 REMOVE_REGION 什么都没删，必须原样返回 state。
    const next = run(HYDRATED, { type: "REMOVE_REGION", questionId: "q-1", pageNumber: 2 });
    expect(next).toBe(HYDRATED);
    expect(q(next, "q-1").regions).toHaveLength(1);
    expect(next.dirtyQuestionIds.has("q-1")).toBe(false);
    expect(next.adjustedQuestionIds.has("q-1")).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// 资产管理
// ---------------------------------------------------------------------------

describe("资产管理", () => {
  it("PATCH_ASSET_ROLE 转 option 时分配下一个空闲字母，转回 question 时清掉 optionKey", () => {
    const asOption = run(HYDRATED, {
      type: "PATCH_ASSET_ROLE",
      questionId: "q-1",
      assetId: "a-stem",
      role: "option",
    });
    expect(assetOf(asOption, "q-1", "a-stem").optionKey).toBe("A");

    const back = run(asOption, {
      type: "PATCH_ASSET_ROLE",
      questionId: "q-1",
      assetId: "a-stem",
      role: "question",
    });
    expect(assetOf(back, "q-1", "a-stem").optionKey).toBeNull();
    expect(assetOf(back, "q-1", "a-stem").role).toBe("question");
  });

  it("PATCH_ASSET_ROLE 显式给 optionKey/label 时用显式值", () => {
    const next = run(HYDRATED, {
      type: "PATCH_ASSET_ROLE",
      questionId: "q-1",
      assetId: "a-stem",
      role: "option",
      optionKey: "E",
      label: "选项图",
    });
    expect(assetOf(next, "q-1", "a-stem").optionKey).toBe("E");
    expect(assetOf(next, "q-1", "a-stem").label).toBe("选项图");
  });

  it("PATCH_ASSET_ROLE 未知题目/未知资产是空操作", () => {
    expect(
      run(HYDRATED, {
        type: "PATCH_ASSET_ROLE",
        questionId: "q-1",
        assetId: "nope",
        role: "option",
      }),
    ).toBe(HYDRATED);
  });

  it("ASSIGN_OPTION_LETTERS 按 bbox.y 升序分配 A/B/C/D —— 08b §4.4 黄金坐标", () => {
    // 传入顺序故意打乱（D 段在前、A 段在后），证明排序依据是 y 而不是入参顺序。
    const next = run(HYDRATED, {
      type: "ASSIGN_OPTION_LETTERS",
      questionId: "q-1",
      assetIds: ["a-opt-5", "a-opt-3", "a-opt-2", "a-opt-4"],
    });

    const letters = Object.fromEntries(
      GOLDEN_OPTIONS.map((option) => [option.id, assetOf(next, "q-1", option.id).optionKey]),
    );
    expect(letters).toEqual({ "a-opt-2": "A", "a-opt-3": "B", "a-opt-4": "C", "a-opt-5": "D" });
    for (const option of GOLDEN_OPTIONS) {
      expect(assetOf(next, "q-1", option.id).role).toBe("option");
    }
    // 题干图不在选中集合里，角色与 optionKey 都不动。
    expect(assetOf(next, "q-1", "a-stem").role).toBe("question");
    expect(assetOf(next, "q-1", "a-stem").optionKey).toBeNull();
    expect(next.dirtyQuestionIds.has("q-1")).toBe(true);
  });

  it("ASSIGN_OPTION_LETTERS 部分勾选时跳过未选中选项图已占用的字母（不产出两张同字母）", () => {
    // 未选中的 a-hold 已持有 A；重建只勾了两张图——它们必须拿 B、C，而不是 A、B。
    // 这是验收 43「同一字母不能绑两张」在 reducer 里的落点：字母分配必须感知题内其它选项图。
    const state = initReviewState(
      makePayload({
        sections: [
          wireSection({
            id: "s-1",
            questions: [
              wireQuestion({
                id: "q-partial",
                sectionId: "s-1",
                number: "1",
                assets: [
                  wireAsset({
                    id: "a-hold",
                    role: "option",
                    optionKey: "A",
                    bbox: { x: 8, y: 10, width: 10, height: 10 },
                  }),
                  wireAsset({ id: "a-low", bbox: { x: 8, y: 40, width: 10, height: 10 } }),
                  wireAsset({ id: "a-high", bbox: { x: 8, y: 70, width: 10, height: 10 } }),
                ],
              }),
            ],
          }),
        ],
      }),
    );
    const next = run(state, {
      type: "ASSIGN_OPTION_LETTERS",
      questionId: "q-partial",
      // 传入顺序刻意倒置，证明分配仍按 y 升序。
      assetIds: ["a-high", "a-low"],
    });

    expect(assetOf(next, "q-partial", "a-low")).toMatchObject({ role: "option", optionKey: "B" });
    expect(assetOf(next, "q-partial", "a-high")).toMatchObject({ role: "option", optionKey: "C" });
    // 未选中的选项图保留原字母，不被顶掉。
    expect(assetOf(next, "q-partial", "a-hold")).toMatchObject({ role: "option", optionKey: "A" });
    // 题内没有任何两张选项图共用同一字母。
    const keys = q(next, "q-partial")
      .assets.map((asset) => asset.optionKey)
      .filter((key): key is string => key != null);
    expect(new Set(keys).size).toBe(keys.length);
  });

  it("ASSIGN_OPTION_LETTERS 超过 8 张时退化到数字编号（不产生 undefined 字母）", () => {
    const many = Array.from({ length: 10 }, (_, index) =>
      wireAsset({
        id: `a-many-${index}`,
        bbox: { x: 1, y: index, width: 5, height: 5 },
        pageId: "p-2",
      }),
    );
    const state = initReviewState(
      makePayload({
        sections: [
          wireSection({
            id: "s-1",
            questions: [
              wireQuestion({ id: "q-many", sectionId: "s-1", number: "1", assets: many }),
            ],
          }),
        ],
      }),
    );
    const next = run(state, {
      type: "ASSIGN_OPTION_LETTERS",
      questionId: "q-many",
      assetIds: many.map((asset) => asset.id),
    });
    expect(OPTION_LETTERS).toHaveLength(8);
    expect(next.questions["q-many"]?.assets[7]?.optionKey).toBe("H");
    expect(next.questions["q-many"]?.assets[8]?.optionKey).toBe("9");
  });

  it("UNGROUP_ASSET 把资产打回 question 并清掉 optionKey", () => {
    const grouped = run(HYDRATED, {
      type: "ASSIGN_OPTION_LETTERS",
      questionId: "q-1",
      assetIds: ["a-opt-2"],
    });
    expect(assetOf(grouped, "q-1", "a-opt-2").optionKey).toBe("A");
    const ungrouped = run(grouped, { type: "UNGROUP_ASSET", questionId: "q-1", assetId: "a-opt-2" });
    expect(assetOf(ungrouped, "q-1", "a-opt-2").role).toBe("question");
    expect(assetOf(ungrouped, "q-1", "a-opt-2").optionKey).toBeNull();
  });

  it("REMOVE_ASSET 删掉资产并标脏；删的是当前选中项时改选剩下的第一张", () => {
    const selected = run(HYDRATED, {
      type: "SELECT_ASSET",
      questionId: "q-1",
      assetId: "a-stem",
    });
    const next = run(selected, { type: "REMOVE_ASSET", questionId: "q-1", assetId: "a-stem" });
    expect(next.questions["q-1"]?.assets.some((asset) => asset.id === "a-stem")).toBe(false);
    expect(next.selectedAssetId).toBe("a-opt-2");
    expect(next.dirtyQuestionIds.has("q-1")).toBe(true);
  });

  it("REMOVE_ASSET 删掉最后一张资产时退回 region 模式", () => {
    const state = initReviewState(
      makePayload({
        sections: [
          wireSection({
            id: "s-1",
            questions: [
              wireQuestion({
                id: "q-one",
                sectionId: "s-1",
                number: "1",
                assets: [
                  wireAsset({ id: "a-only", bbox: { x: 1, y: 1, width: 5, height: 5 } }),
                ],
              }),
            ],
          }),
        ],
      }),
    );
    const selected = run(state, { type: "SELECT_ASSET", questionId: "q-one", assetId: "a-only" });
    const next = run(selected, { type: "REMOVE_ASSET", questionId: "q-one", assetId: "a-only" });
    expect(next.selectedAssetId).toBeNull();
    expect(next.boxMode).toBe("region");
  });

  it("REMOVE_ASSET 未知资产是空操作", () => {
    expect(run(HYDRATED, { type: "REMOVE_ASSET", questionId: "q-1", assetId: "nope" })).toBe(
      HYDRATED,
    );
  });
});

// ---------------------------------------------------------------------------
// 键盘删除
// ---------------------------------------------------------------------------

describe("DELETE_SELECTED", () => {
  it("asset 模式下删掉选中的资产", () => {
    const selected = run(HYDRATED, { type: "SELECT_ASSET", questionId: "q-1", assetId: "a-stem" });
    const next = run(selected, { type: "DELETE_SELECTED" });
    expect(next.questions["q-1"]?.assets.some((asset) => asset.id === "a-stem")).toBe(false);
  });

  it("region 模式下删掉当前页的分段", () => {
    const next = run(HYDRATED, { type: "DELETE_SELECTED" });
    expect(q(next, "q-1").regions).toEqual([]);
    expect(next.dirtyQuestionIds.has("q-1")).toBe(true);
  });

  it("没有选中题目时是空操作", () => {
    const empty = createEmptyReviewState(DOC);
    expect(run(empty, { type: "DELETE_SELECTED" })).toBe(empty);
  });
});

// ---------------------------------------------------------------------------
// 字段编辑
// ---------------------------------------------------------------------------

describe("PATCH_QUESTION_FIELD", () => {
  it("改题型为 single/multiple 时补上默认 A-D 选项", () => {
    const next = run(HYDRATED, {
      type: "PATCH_QUESTION_FIELD",
      questionId: "q-4",
      field: "type",
      value: "single",
    });
    expect(q(next, "q-4").options?.map((option) => option.key)).toEqual(["A", "B", "C", "D"]);
  });

  it("改题型为 fill/answer 时清空选项", () => {
    const withOptions = run(HYDRATED, {
      type: "PATCH_QUESTION_FIELD",
      questionId: "q-4",
      field: "type",
      value: "single",
    });
    const next = run(withOptions, {
      type: "PATCH_QUESTION_FIELD",
      questionId: "q-4",
      field: "type",
      value: "fill",
    });
    expect(q(next, "q-4").options).toEqual([]);
  });

  it("score 非数字时落 0（不写 NaN）", () => {
    const next = run(HYDRATED, {
      type: "PATCH_QUESTION_FIELD",
      questionId: "q-1",
      field: "score",
      value: "abc",
    });
    expect(q(next, "q-1").score).toBe(0);
  });

  it("stem / answer / analysis / number / options 各自写回", () => {
    let state = run(HYDRATED, {
      type: "PATCH_QUESTION_FIELD",
      questionId: "q-1",
      field: "stem",
      value: "新题干",
    });
    state = run(state, {
      type: "PATCH_QUESTION_FIELD",
      questionId: "q-1",
      field: "answer",
      value: "D",
    });
    state = run(state, {
      type: "PATCH_QUESTION_FIELD",
      questionId: "q-1",
      field: "analysis",
      value: "因为…",
    });
    state = run(state, {
      type: "PATCH_QUESTION_FIELD",
      questionId: "q-1",
      field: "number",
      value: "7",
    });
    state = run(state, {
      type: "PATCH_QUESTION_FIELD",
      questionId: "q-1",
      field: "options",
      value: [{ key: "A", content: "甲" }],
    });
    expect(q(state, "q-1").stem).toBe("新题干");
    expect(q(state, "q-1").answer).toBe("D");
    expect(q(state, "q-1").analysis).toBe("因为…");
    expect(q(state, "q-1").number).toBe("7");
    expect(q(state, "q-1").options).toEqual([{ key: "A", content: "甲" }]);
    expect(state.dirtyQuestionIds.has("q-1")).toBe(true);
    expect(state.saveState.status).toBe("idle");
  });

  it("status 改为 approved 会镜像服务端清掉 needsHumanReview，并标脏", () => {
    const next = run(HYDRATED, {
      type: "PATCH_QUESTION_FIELD",
      questionId: "q-4",
      field: "status",
      value: "approved",
    });
    expect(q(next, "q-4").status).toBe("approved");
    // 服务端的 0002 迁移里 status=approved 与 needs_human_review 互斥——本地跟着镜像，
    // 否则保存回执合并回来会看到一次虚假的"变回去了"。
    expect(q(next, "q-4").needsHumanReview).toBe(false);
    expect(next.dirtyQuestionIds.has("q-4")).toBe(true);
  });

  it("status 改回非 approved 不动 needsHumanReview（清不了，也不该被本地清）", () => {
    const approved = run(HYDRATED, {
      type: "PATCH_QUESTION_FIELD",
      questionId: "q-1",
      field: "status",
      value: "approved",
    });
    const back = run(approved, {
      type: "PATCH_QUESTION_FIELD",
      questionId: "q-1",
      field: "status",
      value: "pending",
    });
    expect(q(back, "q-1").status).toBe("pending");
    expect(q(back, "q-1").needsHumanReview).toBe(false);
  });

  it("编辑会清掉「已保存」提示（saveState 回到 idle）", () => {
    const saved = run(HYDRATED, { type: "SET_SAVE_STATE", status: "saved", message: "已保存" });
    const edited = run(saved, {
      type: "PATCH_QUESTION_FIELD",
      questionId: "q-1",
      field: "stem",
      value: "x",
    });
    expect(edited.saveState).toEqual({ status: "idle", message: "" });
  });

  it("未知题目是空操作", () => {
    expect(
      run(HYDRATED, { type: "PATCH_QUESTION_FIELD", questionId: "nope", field: "stem", value: "x" }),
    ).toBe(HYDRATED);
  });
});

describe("标签", () => {
  it("ADD_TAG 追加到题目尾部并标脏", () => {
    const next = run(HYDRATED, { type: "ADD_TAG", questionId: "q-1", tag: "函数" });
    expect(q(next, "q-1").tags).toEqual(["几何", "函数"]);
    expect(next.dirtyQuestionIds.has("q-1")).toBe(true);
  });

  it("重复标签是空操作", () => {
    expect(run(HYDRATED, { type: "ADD_TAG", questionId: "q-1", tag: "几何" })).toBe(HYDRATED);
  });

  it("REMOVE_TAG 移除标签；不存在时是空操作", () => {
    const next = run(HYDRATED, { type: "REMOVE_TAG", questionId: "q-1", tag: "几何" });
    expect(q(next, "q-1").tags).toEqual([]);
    expect(run(HYDRATED, { type: "REMOVE_TAG", questionId: "q-1", tag: "nope" })).toBe(HYDRATED);
  });

  it("SET_TAG_CATALOG 写入候选标签目录（客户端独有状态）", () => {
    const next = run(HYDRATED, {
      type: "SET_TAG_CATALOG",
      entries: [
        { name: "函数", isPreset: true },
        { name: "自定义", isPreset: false },
      ],
    });
    expect(next.tagCatalog).toEqual([
      { name: "函数", isPreset: true },
      { name: "自定义", isPreset: false },
    ]);
  });
});

// ---------------------------------------------------------------------------
// 双路差异：RESOLVE_CONFLICT_FIELD / ADOPT_ALL
// ---------------------------------------------------------------------------

describe("RESOLVE_CONFLICT_FIELD", () => {
  it("未全部处理完时一致性不变，只记下 resolution 并按来源写回字段", () => {
    const next = run(HYDRATED, {
      type: "RESOLVE_CONFLICT_FIELD",
      questionId: "q-1",
      field: "stem",
      resolution: "text",
    });
    expect(q(next, "q-1").fieldDiffs[0]?.resolution).toBe("text");
    expect(q(next, "q-1").fieldDiffs[1]?.resolution).toBeNull();
    expect(q(next, "q-1").stem).toBe("文字层题干");
    expect(q(next, "q-1").consistency).toBe("conflict");
  });

  it("处理掉最后一条时重算为 both_agree", () => {
    const partial = run(HYDRATED, {
      type: "RESOLVE_CONFLICT_FIELD",
      questionId: "q-1",
      field: "stem",
      resolution: "text",
    });
    const done = run(partial, {
      type: "RESOLVE_CONFLICT_FIELD",
      questionId: "q-1",
      field: "answer",
      resolution: "vision",
    });
    expect(q(done, "q-1").fieldDiffs.map((diff) => diff.resolution)).toEqual(["text", "vision"]);
    expect(q(done, "q-1").answer).toBe("C");
    expect(q(done, "q-1").consistency).toBe("both_agree");
  });

  it("manual 时用显式传入的值覆盖", () => {
    const next = run(HYDRATED, {
      type: "RESOLVE_CONFLICT_FIELD",
      questionId: "q-1",
      field: "stem",
      resolution: "manual",
      value: "教师手写的题干",
    });
    expect(q(next, "q-1").stem).toBe("教师手写的题干");
    expect(q(next, "q-1").fieldDiffs[0]?.resolution).toBe("manual");
  });

  it("重复处理同一条 / 未知字段是空操作", () => {
    const once = run(HYDRATED, {
      type: "RESOLVE_CONFLICT_FIELD",
      questionId: "q-1",
      field: "stem",
      resolution: "text",
    });
    expect(
      run(once, { type: "RESOLVE_CONFLICT_FIELD", questionId: "q-1", field: "stem", resolution: "vision" }),
    ).toBe(once);
    expect(
      run(HYDRATED, {
        type: "RESOLVE_CONFLICT_FIELD",
        questionId: "q-1",
        field: "score",
        resolution: "text",
      }),
    ).toBe(HYDRATED);
  });

  it("处理完差异也算一次编辑（标脏）", () => {
    const next = run(HYDRATED, {
      type: "RESOLVE_CONFLICT_FIELD",
      questionId: "q-1",
      field: "stem",
      resolution: "text",
    });
    expect(next.dirtyQuestionIds.has("q-1")).toBe(true);
  });
});

describe("ADOPT_ALL", () => {
  it("把所有待处理差异一次性按来源落定，并重算 both_agree", () => {
    const next = run(HYDRATED, { type: "ADOPT_ALL", source: "text" });
    const q1 = q(next, "q-1");
    expect(q1.fieldDiffs.every((diff) => diff.resolution === "text")).toBe(true);
    expect(q1.stem).toBe("文字层题干");
    expect(q1.answer).toBe("B");
    expect(q1.consistency).toBe("both_agree");
    expect(next.dirtyQuestionIds.has("q-1")).toBe(true);
    // 其他题目没有待处理差异，不受影响。
    expect(q(next, "q-2").consistency).toBe("both_agree");
    expect(next.dirtyQuestionIds.has("q-2")).toBe(false);
  });

  it("vision 来源取视觉值", () => {
    const next = run(HYDRATED, { type: "ADOPT_ALL", source: "vision" });
    expect(q(next, "q-1").stem).toBe("视觉题干");
    expect(q(next, "q-1").answer).toBe("C");
  });

  it("没有任何待处理差异时是空操作", () => {
    const clean = run(HYDRATED, { type: "ADOPT_ALL", source: "text" });
    expect(run(clean, { type: "ADOPT_ALL", source: "vision" })).toBe(clean);
  });

  it("只落定能写回的字段：images 这类纯服务端维度保持未处理，题目不翻成 both_agree", () => {
    const state = initReviewState(
      makePayload({
        sections: [
          wireSection({
            id: "s-1",
            questions: [
              wireQuestion({
                id: "q-diff",
                sectionId: "s-1",
                agreement: "conflict",
                fieldDiff: [
                  { field: "stem", textValue: "文字层题干", visionValue: "视觉题干", similarity: 0.4 },
                  { field: "images", textValue: [{ role: "option" }], visionValue: [], similarity: null },
                ],
              }),
            ],
          }),
        ],
      }),
    );
    const next = run(state, { type: "ADOPT_ALL", source: "text" });
    const diff = q(next, "q-diff");
    // 能自动写回的 stem 落定；`images` 不是 `applyFieldResolution` 能写的维度 → 保持 null。
    expect(diff.fieldDiffs.map((entry) => entry.resolution)).toEqual(["text", null]);
    expect(diff.stem).toBe("文字层题干");
    // 仍有未处理维度 → 不得降级为 both_agree（docs/rebuild/08b §6.3 的逐维度仲裁）。
    expect(diff.consistency).toBe("conflict");
  });

  it("唯一待处理差异是 images 时 ADOPT_ALL 是空操作（不算已落定，返回原 state）", () => {
    const state = initReviewState(
      makePayload({
        sections: [
          wireSection({
            id: "s-1",
            questions: [
              wireQuestion({
                id: "q-img",
                sectionId: "s-1",
                agreement: "conflict",
                fieldDiff: [{ field: "images", textValue: [1], visionValue: [2], similarity: null }],
              }),
            ],
          }),
        ],
      }),
    );
    expect(run(state, { type: "ADOPT_ALL", source: "text" })).toBe(state);
    expect(run(state, { type: "ADOPT_ALL", source: "vision" })).toBe(state);
    expect(q(state, "q-img").fieldDiffs[0]?.resolution).toBeNull();
    expect(q(state, "q-img").consistency).toBe("conflict");
  });
});

// ---------------------------------------------------------------------------
// 分节管理
// ---------------------------------------------------------------------------

describe("分节管理", () => {
  it("RENAME_SECTION / SET_SECTION_SUBJECT 改对应字段", () => {
    const renamed = run(HYDRATED, { type: "RENAME_SECTION", sectionId: "s-1", label: "一、单选题" });
    expect(renamed.sections["s-1"]?.label).toBe("一、单选题");
    const subject = run(renamed, {
      type: "SET_SECTION_SUBJECT",
      sectionId: "s-1",
      subject: "数学",
    });
    expect(subject.sections["s-1"]?.subject).toBe("数学");
    expect(run(HYDRATED, { type: "RENAME_SECTION", sectionId: "nope", label: "x" })).toBe(HYDRATED);
  });

  it("TOGGLE_SECTION_QUESTION_FLAG：该节还有题目时拒绝开启「题目节」", () => {
    // s-1 有 q-1/q-2，且它本来就是题目节——先关掉再试图打开，模拟教师的误操作。
    const off = run(HYDRATED, {
      type: "TOGGLE_SECTION_QUESTION_FLAG",
      sectionId: "s-1",
      isQuestionSection: false,
    });
    expect(off.sections["s-1"]?.isQuestionSection).toBe(false);
    const on = run(off, {
      type: "TOGGLE_SECTION_QUESTION_FLAG",
      sectionId: "s-1",
      isQuestionSection: true,
    });
    expect(on).toBe(off); // 客户端拒绝，状态原地不动
  });

  it("TOGGLE_SECTION_QUESTION_FLAG：空节可以开启", () => {
    const on = run(HYDRATED, {
      type: "TOGGLE_SECTION_QUESTION_FLAG",
      sectionId: "s-3",
      isQuestionSection: true,
    });
    expect(on.sections["s-3"]?.isQuestionSection).toBe(true);
  });

  it("MOVE_QUESTION_TO_SECTION 只改 sectionId，不做题号冲突预检（服务端 409 才是权威）", () => {
    const payload = makePayload({
      sections: [
        wireSection({
          id: "s-1",
          label: "一",
          questions: [wireQuestion({ id: "qa", sectionId: "s-1", number: "1" })],
        }),
        wireSection({
          id: "s-2",
          label: "二",
          ordinal: 2,
          questions: [wireQuestion({ id: "qb", sectionId: "s-2", number: "1" })],
        }),
      ],
    });
    const state = initReviewState(payload);
    // 目标分节里已经有一道题号同为 "1" 的题——客户端不拦，直接改归属。
    const moved = run(state, { type: "MOVE_QUESTION_TO_SECTION", questionId: "qb", sectionId: "s-1" });
    expect(moved.questions["qb"]?.sectionId).toBe("s-1");
    expect(moved.questionOrder).toEqual(["qa", "qb"]);
    expect(
      questionsBySection(moved).find((group) => group.section.id === "s-1")?.questions.map((item) => item.id),
    ).toEqual(["qa", "qb"]);
  });

  it("MOVE_QUESTION_TO_SECTION 移到原分节 / 未知目标时是空操作", () => {
    expect(
      run(HYDRATED, { type: "MOVE_QUESTION_TO_SECTION", questionId: "q-1", sectionId: "s-1" }),
    ).toBe(HYDRATED);
    expect(
      run(HYDRATED, { type: "MOVE_QUESTION_TO_SECTION", questionId: "q-1", sectionId: "nope" }),
    ).toBe(HYDRATED);
  });
});

// ---------------------------------------------------------------------------
// 保存 / 批量操作生命周期
// ---------------------------------------------------------------------------

describe("保存与批量操作", () => {
  it("SET_SAVE_STATE 记录状态与消息", () => {
    const next = run(HYDRATED, { type: "SET_SAVE_STATE", status: "saving" });
    expect(next.saveState).toEqual({ status: "saving", message: "" });
    const withMessage = run(next, { type: "SET_SAVE_STATE", status: "error", message: "网络错误" });
    expect(withMessage.saveState).toEqual({ status: "error", message: "网络错误" });
  });

  it("BULK_STARTED 记录进行中的动作", () => {
    const next = run(HYDRATED, { type: "BULK_STARTED", action: "approve_without_review" });
    expect(next.bulk.action).toBe("approve_without_review");
  });

  it("BULK_SUCCEEDED(approve_without_review) 只翻转 pending 且模型判定无需核查的题目", () => {
    const next = run(HYDRATED, {
      type: "BULK_SUCCEEDED",
      action: "approve_without_review",
      changed: 2,
      reviewRequired: 3,
    });
    expect(q(next, "q-1").status).toBe("approved");
    expect(q(next, "q-3").status).toBe("approved");
    expect(q(next, "q-2").status).toBe("approved");
    // 需要人工核查的题绝不被自动入库。
    expect(q(next, "q-4").status).toBe("needs_attention");
    expect(next.bulk.action).toBeNull();
    expect(next.bulk.notice).toBe("已入库 2 道模型明确判定无需核查的题目；另有 3 道需要人工核查");
    expect(next.bulk.showUnapprovedSummary).toBe(true);
  });

  it("BULK_SUCCEEDED(approve_all) 把当前加载的**每一道**未入库题翻成 approved（含需核查的）", () => {
    const next = run(HYDRATED, { type: "BULK_SUCCEEDED", action: "approve_all", changed: 3 });
    expect(q(next, "q-1").status).toBe("approved");
    expect(q(next, "q-2").status).toBe("approved");
    expect(q(next, "q-3").status).toBe("approved");
    // 与 approve_without_review 的关键差别：需要人工核查的题**也**入库。
    expect(q(next, "q-4").status).toBe("approved");
    expect(q(next, "q-4").needsHumanReview).toBe(false);
    expect(next.bulk.action).toBeNull();
    expect(next.bulk.notice).toBe("已将 3 道题标记为已入库");
    // 没有"还有 N 道没入库"的摘要可显示——这一次是全量。
    expect(next.bulk.showUnapprovedSummary).toBe(false);
  });

  it("BULK_SUCCEEDED(remove_all_from_bank) 把已入库的退回待审，题干与框选保留", () => {
    const next = run(HYDRATED, {
      type: "BULK_SUCCEEDED",
      action: "remove_all_from_bank",
      changed: 1,
    });
    expect(q(next, "q-2").status).toBe("pending");
    expect(q(next, "q-4").status).toBe("needs_attention");
    expect(q(next, "q-2").stem).toBe("第二题题干");
    expect(q(next, "q-1").regions).toHaveLength(1);
    expect(next.bulk.notice).toBe("已将 1 道题移出题库，题目和框选仍保留");
  });

  it("BULK_FAILED 清掉进行中的动作并把错误写进保存态", () => {
    const started = run(HYDRATED, { type: "BULK_STARTED", action: "remove_all_from_bank" });
    const next = run(started, { type: "BULK_FAILED", message: "服务端 500" });
    expect(next.bulk.action).toBeNull();
    expect(next.saveState).toEqual({ status: "error", message: "服务端 500" });
  });
});

// ---------------------------------------------------------------------------
// 文档元信息 / 答案导入 / 重识别 / 就绪错误
// ---------------------------------------------------------------------------

describe("文档元信息编辑器", () => {
  it("SET_DOCUMENT_META_FIELD 改草稿，不动 document", () => {
    const next = run(HYDRATED, {
      type: "SET_DOCUMENT_META_FIELD",
      field: "year",
      value: "2021",
    });
    expect(next.documentMetaDraft.year).toBe("2021");
    expect(next.document.sourceYear).toBe(2020);
  });

  it("SET_DOCUMENT_META_RESULT 写消息", () => {
    expect(
      run(HYDRATED, { type: "SET_DOCUMENT_META_RESULT", message: "已保存" }).documentMetaMessage,
    ).toBe("已保存");
  });
});

describe("答案导入", () => {
  it("ANSWER_IMPORT_STARTED 进入导入中并给出进度文案", () => {
    const next = run(HYDRATED, { type: "ANSWER_IMPORT_STARTED" });
    expect(next.answerImport.importing).toBe(true);
    expect(next.answerImport.message).toBe("正在准备答案页…");
  });

  it("ANSWER_IMPORT_BATCH 用「非空才覆盖」的语义写回答案/解析", () => {
    const applied = run(HYDRATED, {
      type: "ANSWER_IMPORT_BATCH",
      message: "第 1 批",
      matches: [{ questionId: "q-1", answer: "C" }],
    });
    expect(q(applied, "q-1").answer).toBe("C");
    expect(q(applied, "q-1").analysis).toBe(""); // 匹配里没有解析 → 保持原值（空）
    const withAnalysis = run(applied, {
      type: "ANSWER_IMPORT_BATCH",
      message: "第 2 批",
      matches: [{ questionId: "q-1", analysis: "答案是 C" }],
    });
    expect(q(withAnalysis, "q-1").answer).toBe("C");
    expect(q(withAnalysis, "q-1").analysis).toBe("答案是 C");
  });

  it("跨批累积未匹配/低置信度，缺号取最后一批的结论", () => {
    const first = run(HYDRATED, {
      type: "ANSWER_IMPORT_BATCH",
      message: "第 1 批",
      unknownNumbers: ["9", "10"],
      lowConfidenceNumbers: ["11"],
      missingNumbers: ["7", "8"],
    });
    const second = run(first, {
      type: "ANSWER_IMPORT_BATCH",
      message: "第 2 批",
      unknownNumbers: ["10", "12"],
      lowConfidenceNumbers: [],
      missingNumbers: ["7"],
    });
    expect(second.answerImport.unknownNumbers).toEqual(["9", "10", "12"]);
    expect(second.answerImport.lowConfidenceNumbers).toEqual(["11"]);
    expect(second.answerImport.missingNumbers).toEqual(["7"]);
    expect(second.answerImport.importing).toBe(true);
  });

  it("未知 questionId 的匹配被忽略，不炸", () => {
    const next = run(HYDRATED, {
      type: "ANSWER_IMPORT_BATCH",
      message: "x",
      matches: [{ questionId: "nope", answer: "A" }],
    });
    expect(next.questionOrder).toEqual(["q-1", "q-2", "q-3", "q-4"]);
  });

  it("ANSWER_IMPORT_FINISHED 结束导入但保留汇总列表", () => {
    const first = run(HYDRATED, {
      type: "ANSWER_IMPORT_BATCH",
      message: "第 1 批",
      unknownNumbers: ["9"],
    });
    const done = run(first, { type: "ANSWER_IMPORT_FINISHED", message: "完成：补了 3 题" });
    expect(done.answerImport.importing).toBe(false);
    expect(done.answerImport.message).toBe("完成：补了 3 题");
    expect(done.answerImport.unknownNumbers).toEqual(["9"]);
  });
});

describe("单题重识别", () => {
  it("REEXTRACT_STARTED 记住进行中的题目", () => {
    expect(run(HYDRATED, { type: "REEXTRACT_STARTED", questionId: "q-1" }).reextract.questionId).toBe(
      "q-1",
    );
  });

  it("REEXTRACT_FINISHED 合并结果、并集标签、按 needsHumanReview 定状态、清两路脏标记", () => {
    const dirty = run(HYDRATED, { type: "ADD_REGION", questionId: "q-1", pageNumber: 2 });
    expect(dirty.dirtyQuestionIds.has("q-1")).toBe(true);
    expect(dirty.adjustedQuestionIds.has("q-1")).toBe(true);

    const next = run(dirty, {
      type: "REEXTRACT_FINISHED",
      questionId: "q-1",
      patch: { stem: "重识别后的题干", tags: ["函数", "几何"], needsHumanReview: false },
    });
    const question = q(next, "q-1");
    expect(question.stem).toBe("重识别后的题干");
    expect([...question.tags].sort()).toEqual(["几何", "函数"]);
    expect(question.status).toBe("pending");
    expect(question.page).toBe(1); // 主页仍取 regions[0]
    expect(question.regions).toHaveLength(2); // 框选以本地为准，不被识别结果覆盖
    expect(next.dirtyQuestionIds.has("q-1")).toBe(false);
    expect(next.adjustedQuestionIds.has("q-1")).toBe(false);
    expect(next.reextract.questionId).toBeNull();
  });

  it("patch 里 answer 为空时保留原答案（不把已确认的答案抹掉）", () => {
    const next = run(HYDRATED, {
      type: "REEXTRACT_FINISHED",
      questionId: "q-1",
      patch: { stem: "新题干", answer: "", analysis: "" },
    });
    expect(q(next, "q-1").answer).toBe("B");
    expect(q(next, "q-1").analysis).toBe("");
  });

  it("needsHumanReview 为真时状态落 needs_attention", () => {
    const next = run(HYDRATED, {
      type: "REEXTRACT_FINISHED",
      questionId: "q-2",
      patch: { stem: "x", needsHumanReview: true },
    });
    expect(q(next, "q-2").status).toBe("needs_attention");
  });

  it("带 error 时清掉进行中标记并把错误写进保存态", () => {
    const started = run(HYDRATED, { type: "REEXTRACT_STARTED", questionId: "q-1" });
    const next = run(started, {
      type: "REEXTRACT_FINISHED",
      questionId: "q-1",
      error: "模型超时",
    });
    expect(next.reextract.questionId).toBeNull();
    expect(next.saveState).toEqual({ status: "error", message: "模型超时" });
  });
});

describe("就绪错误", () => {
  it("SET_API_ERROR 记录 review_not_ready 等结构化错误，可再次清空", () => {
    const next = run(HYDRATED, {
      type: "SET_API_ERROR",
      error: { code: "review_not_ready", detail: "页面尚未全部就绪", extra: { pending: 2 } },
    });
    expect(next.lastApiError?.code).toBe("review_not_ready");
    expect(run(next, { type: "SET_API_ERROR", error: null }).lastApiError).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// 选择器
// ---------------------------------------------------------------------------

type Consistency = ReviewQuestion["consistency"];

function mkQuestion(id: string, number: string, consistency: Consistency): ReviewQuestion {
  return {
    id,
    number,
    consistency,
    sectionId: "s-1",
    type: "single",
    stem: `${number} 的题干`,
    options: null,
    answer: "",
    answerSource: null,
    answerStatus: "missing",
    analysis: "",
    score: 0,
    page: 1,
    bbox: { x: 0, y: 0, width: 10, height: 10 },
    regions: [],
    assets: [],
    tags: [],
    status: "pending",
    needsHumanReview: false,
    confidence: 0.5,
    fieldDiffs: [],
  } satisfies ReviewQuestion;
}

describe("selectors", () => {
  describe("questionsBySection", () => {
    it("按 sectionOrder 分组、节内按 questionOrder，空节也返回", () => {
      const groups = questionsBySection(HYDRATED);
      expect(groups.map((group) => group.section.id)).toEqual(["s-1", "s-2", "s-3"]);
      expect(groups[0]?.questions.map((item) => item.id)).toEqual(["q-1", "q-2"]);
      expect(groups[1]?.questions.map((item) => item.id)).toEqual(["q-3", "q-4"]);
      expect(groups[2]?.questions).toEqual([]);
    });
  });

  describe("sortQuestionsByConsistency", () => {
    it("conflict 最前、both_agree 最后（其余按 vision_only → text_only → vision_single → 无结论）", () => {
      const list = [
        mkQuestion("f", "6", "both_agree"),
        mkQuestion("e", "5", "vision_single"),
        mkQuestion("d", "4", "text_only"),
        mkQuestion("c", "3", "vision_only"),
        mkQuestion("b", "2", null),
        mkQuestion("a", "1", "conflict"),
      ];
      expect(sortQuestionsByConsistency(list).map((item) => item.id)).toEqual([
        "a", // conflict
        "c", // vision_only
        "d", // text_only
        "e", // vision_single
        "b", // 无结论
        "f", // both_agree
      ]);
    });

    it("同档按题号数值排序（10 排在 9 之后，不是字典序）", () => {
      const list = [
        mkQuestion("q10", "10", "conflict"),
        mkQuestion("q9", "9", "conflict"),
        mkQuestion("q2", "2", "conflict"),
      ];
      expect(sortQuestionsByConsistency(list).map((item) => item.id)).toEqual(["q2", "q9", "q10"]);
    });

    it("不改动入参数组，且是非题号时按 id 稳定兜底", () => {
      const list = [mkQuestion("b", "甲", "conflict"), mkQuestion("a", "甲", "conflict")];
      const sorted = sortQuestionsByConsistency(list);
      expect(sorted.map((item) => item.id)).toEqual(["a", "b"]);
      expect(list.map((item) => item.id)).toEqual(["b", "a"]);
    });

    it("真实夹具上 conflict 在前、both_agree 在后", () => {
      const ids = sortQuestionsByConsistency(Object.values(HYDRATED.questions)).map(
        (item) => item.id,
      );
      expect(ids[0]).toBe("q-1"); // conflict
      expect(ids[ids.length - 1]).toBe("q-2"); // both_agree
    });
  });

  describe("consistencyCounts", () => {
    it("逐档计数并给出 total", () => {
      const counts = consistencyCounts([
        mkQuestion("a", "1", "conflict"),
        mkQuestion("b", "2", "conflict"),
        mkQuestion("c", "3", "vision_only"),
        mkQuestion("d", "4", "text_only"),
        mkQuestion("e", "5", "vision_single"),
        mkQuestion("f", "6", "both_agree"),
        mkQuestion("g", "7", null),
      ]);
      expect(counts).toEqual({
        conflict: 2,
        vision_only: 1,
        text_only: 1,
        vision_single: 1,
        both_agree: 1,
        none: 1,
        total: 7,
      });
    });

    it("空列表全 0", () => {
      expect(consistencyCounts([])).toEqual({
        conflict: 0,
        vision_only: 0,
        text_only: 0,
        vision_single: 0,
        both_agree: 0,
        none: 0,
        total: 0,
      });
    });
  });

  describe("defaultRegionBBox", () => {
    it("没有任何分段 → 中上部常规框", () => {
      expect(defaultRegionBBox([], 1)).toEqual({ x: 8, y: 8, width: 84, height: 36 });
    });

    it("往首段之前扩展 → 页面下半部", () => {
      expect(defaultRegionBBox([{ pageNumber: 3 }], 2)).toEqual({
        x: 8,
        y: 55,
        width: 84,
        height: 38,
      });
    });

    it("往末尾之后扩展 → 页面顶部", () => {
      expect(defaultRegionBBox([{ pageNumber: 3 }], 4)).toEqual({
        x: 8,
        y: 6,
        width: 84,
        height: 42,
      });
    });
  });

  describe("assetsForPage", () => {
    it("汇总该页上所有题目的资产；页码为 null 的资产不出现在任何页", () => {
      expect(assetsForPage(HYDRATED, 1).map((asset) => asset.id)).toEqual([
        "a-stem",
        "a-opt-2",
        "a-opt-3",
        "a-opt-4",
        "a-opt-5",
      ]);
      expect(assetsForPage(HYDRATED, 2)).toEqual([]);
    });
  });

  describe("unresolvedFieldDiffs", () => {
    it("只返回尚未处理的差异行", () => {
      expect(unresolvedFieldDiffs(q(HYDRATED, "q-1"))).toHaveLength(2);
      const partial = run(HYDRATED, {
        type: "RESOLVE_CONFLICT_FIELD",
        questionId: "q-1",
        field: "stem",
        resolution: "text",
      });
      const remaining = unresolvedFieldDiffs(q(partial, "q-1"));
      expect(remaining.map((diff) => diff.field)).toEqual(["answer"]);
      expect(unresolvedFieldDiffs(q(HYDRATED, "q-2"))).toEqual([]);
    });
  });
});
