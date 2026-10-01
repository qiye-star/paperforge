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
  adjacentQuestionId,
  assetsForPage,
  consistencyCounts,
  createEmptyReviewState,
  defaultAnswerBBox,
  defaultRegionBBox,
  diagnosedQuestionIds,
  initReviewState,
  normalizeOptions,
  LOOSE_CHOICE_TAIL,
  looseImageChoices,
  looseImageCurrentBox,
  looseImageDefaultSelection,
  looseImageRailItems,
  looseImageSectionId,
  looseImageTargetLabel,
  looseImageTargetQuestionIds,
  looseImagesByAssetId,
  materialExcerpt,
  mergeTargetQuestions,
  otherQuestionSources,
  pendingLooseImages,
  sameBoxesByPage,
  nearestQuestionForGap,
  nextUnapprovedQuestionId,
  questionBoxLabels,
  questionBoxStatus,
  questionListGroups,
  questionListOrder,
  questionNextToMaterial,
  questionsBySection,
  questionsInPaperOrder,
  reviewReducer,
  sectionShortName,
  sectionShortTag,
  sortQuestionsByConsistency,
  unresolvedFieldDiffs,
  type ReviewAction,
  type ReviewDiagnostic,
  type ReviewDocumentPayload,
  type ReviewQuestion,
  type ReviewRegion,
  type ReviewState,
} from "./reviewMachine";
import { projectReviewState } from "./reviewProjection";

type WireQ = components["schemas"]["QuestionReviewOut"];
type WireQuestionOut = components["schemas"]["QuestionOut"];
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
    source: "manual",
    part: "question",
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
    mergeOptOut: false,
    needsHumanReview: false,
    number: "1",
    options: null,
    pageNumber: 1,
    regions: [],
    score: 5,
    sources: [],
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
    subjectNeedsReview: false,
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
      { field: "stem", textValue: "文字层题干", visionValue: "视觉题干", similarity: 0.4, suspicious: false },
      { field: "answer", textValue: "B", visionValue: "C", similarity: null, suspicious: false },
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

  it("识题没给出整体范围（bbox 为 null、也没有框选）时用默认框，不崩", () => {
    const payload = basePayload();
    const question = payload.sections.flatMap((section) => section.questions ?? [])[0]!;
    question.bbox = null;
    question.regions = [];
    const hydrated = q(initReviewState(payload), question.id);
    expect(hydrated.bbox).toEqual(defaultRegionBBox([], question.pageNumber));
    expect(hydrated.page).toBe(question.pageNumber);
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
      suspicious: false,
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

  it("没有任何待处理差异时不改题目，但仍产出一条「采纳结果」（0 题）让界面能说一声", () => {
    const clean = run(HYDRATED, { type: "ADOPT_ALL", source: "text" });
    const again = run(clean, { type: "ADOPT_ALL", source: "vision" });
    expect(again.questions).toBe(clean.questions);
    expect(again.dirtyQuestionIds).toEqual(clean.dirtyQuestionIds);
    expect(again.adoptNotice).toEqual({ seq: 2, source: "vision", questions: 0, fields: 0 });
  });

  it("每次派发都推进 adoptNotice.seq，并如实记下采纳了几题几处", () => {
    const first = run(HYDRATED, { type: "ADOPT_ALL", source: "text" });
    expect(first.adoptNotice?.seq).toBe(1);
    expect(first.adoptNotice?.source).toBe("text");
    expect(first.adoptNotice?.questions).toBeGreaterThan(0);
    expect(first.adoptNotice?.fields).toBeGreaterThanOrEqual(first.adoptNotice?.questions ?? 0);
  });

  it("结构性维度（images 等）与逐条点「用文字层」同一口径：记下裁决、不改正文，题目随之处理完", () => {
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
                  { field: "stem", textValue: "文字层题干", visionValue: "视觉题干", similarity: 0.4, suspicious: false },
                  { field: "images", textValue: [{ role: "option" }], visionValue: [], similarity: null, suspicious: false },
                ],
              }),
            ],
          }),
        ],
      }),
    );
    const next = run(state, { type: "ADOPT_ALL", source: "text" });
    const diff = q(next, "q-diff");
    // stem 写回；`images` 不是 `applyFieldResolution` 能写的维度——只记裁决、正文不动。
    expect(diff.fieldDiffs.map((entry) => entry.resolution)).toEqual(["text", "text"]);
    expect(diff.stem).toBe("文字层题干");
    expect(diff.consistency).toBe("both_agree");
    expect(next.adoptNotice).toMatchObject({ questions: 1, fields: 2 });
  });

  it("唯一待处理差异是 images / 选项数这类结构性维度时，也会被采纳——不再是点了没反应的空操作", () => {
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
                fieldDiff: [{ field: "images", textValue: [1], visionValue: [2], similarity: null, suspicious: false }],
              }),
            ],
          }),
        ],
      }),
    );
    const text = run(state, { type: "ADOPT_ALL", source: "text" });
    expect(q(text, "q-img").fieldDiffs[0]?.resolution).toBe("text");
    expect(q(text, "q-img").consistency).toBe("both_agree");
    expect(text.dirtyQuestionIds.has("q-img")).toBe(true);
    expect(text.adoptNotice).toMatchObject({ questions: 1, fields: 1 });
    const vision = run(state, { type: "ADOPT_ALL", source: "vision" });
    expect(q(vision, "q-img").fieldDiffs[0]?.resolution).toBe("vision");
    // 原 state 没被改动（纯函数）。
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
    answerRegions: [],
    assets: [],
    tags: [],
    aiTagNames: [],
    tagSuggestions: [],
    materialId: null,
    materialOrder: null,
    status: "pending",
    needsHumanReview: false,
    confidence: 0.5,
    fieldDiffs: [],
    sources: [],
    merge: null,
    mergeTarget: null,
    mergeOptOut: false,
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

// ---------------------------------------------------------------------------
// docs/rebuild/10d：新字段的映射，与列表顺序 / 键盘切题 / 框线的选择器
// ---------------------------------------------------------------------------

function wireQuestionsOf(payload: Payload): WireQ[] {
  return payload.sections.flatMap((section) => section.questions ?? []);
}

function wireQ(payload: Payload, id: string): WireQ {
  const found = wireQuestionsOf(payload).find((question) => question.id === id);
  if (!found) throw new Error(`载荷里没有题目 ${id}`);
  return found;
}

function diagnostic(overrides: Partial<ReviewDiagnostic> & Pick<ReviewDiagnostic, "kind">): ReviewDiagnostic {
  return {
    sectionId: null,
    sectionLabel: null,
    number: null,
    pageNumber: 1,
    y: null,
    text: "",
    questionId: null,
    ...overrides,
  };
}

describe("10d：hydrate / merge 的新字段", () => {
  it("region.source 原样映射；旧服务端没给 source 时按 manual", () => {
    const payload = basePayload();
    wireQ(payload, "q-1").regions = [wireRegion({ id: "r-1a", pageNumber: 1, source: "auto_text" })];
    const legacy = wireRegion({ id: "r-3a", pageNumber: 1 }) as Partial<WireRegion>;
    delete legacy.source;
    wireQ(payload, "q-3").regions = [
      wireRegion({ id: "r-3b", pageNumber: 2, position: 1, source: "auto_vision" }),
      legacy as WireRegion,
    ];
    const state = initReviewState(payload);
    expect(q(state, "q-1").regions.map((region) => region.source)).toEqual(["auto_text"]);
    // 按页排好之后：第 1 页那段（缺 source → manual）在前，第 2 页的 auto_vision 在后。
    expect(q(state, "q-3").regions.map((region) => [region.pageNumber, region.source])).toEqual([
      [1, "manual"],
      [2, "auto_vision"],
    ]);
  });

  it("answerRegions 映射成 {id, pageNumber, bbox, source} 并按页排序；同页两段合成外接框；缺省为空数组", () => {
    const payload = basePayload();
    wireQ(payload, "q-1").answerRegions = [
      { pageNumber: 2, bbox: { x: 8, y: 2, width: 84, height: 10 }, source: "manual" },
      { pageNumber: 1, bbox: { x: 8, y: 80, width: 84, height: 8 }, source: "auto_text" },
      // 旧文档回退的 spans 偶尔同页给两段：合成一块（一题一页至多一块，PUT 也只收一块）。
      { pageNumber: 1, bbox: { x: 10, y: 90, width: 80, height: 8 }, source: "auto_text" },
    ];
    const state = initReviewState(payload);
    expect(q(state, "q-1").answerRegions).toEqual([
      { id: "answer:q-1:1", pageNumber: 1, bbox: { x: 8, y: 80, width: 84, height: 18 }, source: "auto_text" },
      { id: "answer:q-1:2", pageNumber: 2, bbox: { x: 8, y: 2, width: 84, height: 10 }, source: "manual" },
    ]);
    expect(q(state, "q-2").answerRegions).toEqual([]);
  });

  it("diagnostics 注水（缺省为空清单），MERGE 换成服务端新的一份", () => {
    expect(HYDRATED.diagnostics).toEqual([]);
    const payload = basePayload();
    payload.diagnostics = [diagnostic({ kind: "vision_extra", questionId: "q-3", number: "3" })];
    const state = initReviewState(payload);
    expect(state.diagnostics).toEqual(payload.diagnostics);
    // 不持有载荷里的对象（reducer 自己的一份）。
    expect(state.diagnostics[0]).not.toBe(payload.diagnostics[0]);

    const next = basePayload();
    next.diagnostics = [diagnostic({ kind: "page_without_boxes", pageNumber: 2 })];
    const merged = run(state, { type: "MERGE_SERVER_QUESTIONS", payload: next });
    expect(merged.diagnostics.map((item) => item.kind)).toEqual(["page_without_boxes"]);
  });

  it("MERGE：脏题保留本地的框与答案区，非脏题取服务端的新版本", () => {
    const first = basePayload();
    wireQ(first, "q-1").answerRegions = [
      { pageNumber: 1, bbox: { x: 1, y: 70, width: 90, height: 10 }, source: "auto_text" },
    ];
    const state = run(initReviewState(first), {
      type: "PATCH_QUESTION_FIELD",
      questionId: "q-1",
      field: "stem",
      value: "本地正在改",
    });

    const second = basePayload();
    wireQ(second, "q-1").answerRegions = [
      { pageNumber: 2, bbox: { x: 1, y: 5, width: 90, height: 10 }, source: "auto_text" },
    ];
    wireQ(second, "q-1").regions = [wireRegion({ id: "r-1a", pageNumber: 1, source: "auto_text" })];
    wireQ(second, "q-3").regions = [wireRegion({ id: "r-3n", pageNumber: 2, source: "auto_text" })];
    const merged = run(state, { type: "MERGE_SERVER_QUESTIONS", payload: second });

    expect(q(merged, "q-1").stem).toBe("本地正在改");
    expect(q(merged, "q-1").answerRegions).toEqual(q(state, "q-1").answerRegions);
    expect(q(merged, "q-1").regions.map((region) => region.source)).toEqual(["manual"]);
    expect(q(merged, "q-3").regions.map((region) => [region.id, region.source])).toEqual([["r-3n", "auto_text"]]);
  });

  it("拖动 / 增删分段之后，整道题的框都翻成 manual（与 PUT regions 的服务端语义一致）", () => {
    const payload = basePayload();
    wireQ(payload, "q-3").regions = [
      wireRegion({ id: "r-3a", pageNumber: 1, source: "auto_vision" }),
      wireRegion({ id: "r-3b", pageNumber: 2, position: 1, source: "auto_vision" }),
    ];
    wireQ(payload, "q-1").regions = [wireRegion({ id: "r-1a", pageNumber: 1, source: "auto_text" })];
    const state = initReviewState(payload);

    const dragged = run(
      run(state, {
        type: "START_DRAG",
        drag: {
          mode: "move",
          questionId: "q-3",
          targetKind: "region",
          targetId: "r-3a",
          pageNumber: 1,
          box: regionOn(state, "q-3", 1).bbox,
        },
      }),
      { type: "PATCH_BOX", box: { x: 10, y: 10, width: 50, height: 20 } },
    );
    expect(q(dragged, "q-3").regions.map((region) => region.source)).toEqual(["manual", "manual"]);

    const added = run(state, { type: "ADD_REGION", questionId: "q-1", pageNumber: 2 });
    expect(q(added, "q-1").regions.map((region) => region.source)).toEqual(["manual", "manual"]);

    const removed = run(state, { type: "REMOVE_REGION", questionId: "q-3", pageNumber: 2 });
    expect(q(removed, "q-3").regions.map((region) => [region.id, region.source])).toEqual([["r-3a", "manual"]]);
  });

  it("SET_LIST_FILTER：换筛选；同值是空操作；MERGE 保留，HYDRATE 回到 all", () => {
    expect(HYDRATED.listFilter).toBe("all");
    const filtered = run(HYDRATED, { type: "SET_LIST_FILTER", filter: "conflict" });
    expect(filtered.listFilter).toBe("conflict");
    expect(run(filtered, { type: "SET_LIST_FILTER", filter: "conflict" })).toBe(filtered);
    // 不动选中项。
    expect(filtered.selectedQuestionId).toBe(HYDRATED.selectedQuestionId);
    const merged = run(filtered, { type: "MERGE_SERVER_QUESTIONS", payload: basePayload() });
    expect(merged.listFilter).toBe("conflict");
    expect(run(filtered, { type: "HYDRATE", payload: basePayload() }).listFilter).toBe("all");
  });
});

describe("10d §四：学科待确认 / AI 标签 / AI 建议", () => {
  function tagPayload(): Payload {
    const payload = basePayload();
    const q1 = wireQ(payload, "q-1");
    q1.tags = [
      { id: "t-1", name: "几何", source: "manual" },
      { id: "t-2", name: "函数", source: "ai" },
    ];
    q1.tagSuggestions = [
      { id: "sg-low", name: "数列", confidence: 0.42, reason: "题干出现通项" },
      { id: "sg-high", name: "不等式", confidence: 0.65, reason: "" },
    ];
    const section = payload.sections[0];
    if (section) section.subjectNeedsReview = true;
    return payload;
  }

  it("hydrate：subjectNeedsReview / AI 标签名 / 建议按置信度降序；旧服务端缺字段时取默认", () => {
    const state = initReviewState(tagPayload());
    expect(state.sections["s-1"]?.subjectNeedsReview).toBe(true);
    expect(state.sections["s-2"]?.subjectNeedsReview).toBe(false);
    expect(q(state, "q-1").tags).toEqual(["几何", "函数"]);
    expect(q(state, "q-1").aiTagNames).toEqual(["函数"]);
    expect(q(state, "q-1").tagSuggestions.map((item) => item.id)).toEqual(["sg-high", "sg-low"]);
    // 没有 tagSuggestions / source 的旧载荷。
    expect(q(HYDRATED, "q-1").aiTagNames).toEqual([]);
    expect(q(HYDRATED, "q-1").tagSuggestions).toEqual([]);
  });

  it("REMOVE_TAG 摘掉 AI 标签时角标一并去掉；再 ADD_TAG 回来不算 AI", () => {
    const state = initReviewState(tagPayload());
    const removed = run(state, { type: "REMOVE_TAG", questionId: "q-1", tag: "函数" });
    expect(q(removed, "q-1").aiTagNames).toEqual([]);
    const readded = run(removed, { type: "ADD_TAG", questionId: "q-1", tag: "函数" });
    expect(q(readded, "q-1").tags).toContain("函数");
    expect(q(readded, "q-1").aiTagNames).toEqual([]);
    // 摘一枚非 AI 标签：aiTagNames 数组身份不变（投影按身份比）。
    const other = run(state, { type: "REMOVE_TAG", questionId: "q-1", tag: "几何" });
    expect(q(other, "q-1").aiTagNames).toBe(q(state, "q-1").aiTagNames);
  });

  it("APPLY_SERVER_TAGS 用回执整体替换标签、不标脏；REMOVE_TAG_SUGGESTION 移掉一条建议", () => {
    const state = initReviewState(tagPayload());
    const applied = run(state, {
      type: "APPLY_SERVER_TAGS",
      questionId: "q-1",
      tags: [
        { id: "t-1", name: "几何", source: "manual" },
        { id: "t-2", name: "函数", source: "ai" },
        { id: "t-3", name: "不等式", source: "manual" },
      ],
    });
    expect(q(applied, "q-1").tags).toEqual(["几何", "函数", "不等式"]);
    expect(q(applied, "q-1").aiTagNames).toEqual(["函数"]);
    expect(applied.dirtyQuestionIds.has("q-1")).toBe(false);

    const dropped = run(applied, {
      type: "REMOVE_TAG_SUGGESTION",
      questionId: "q-1",
      suggestionId: "sg-high",
    });
    expect(q(dropped, "q-1").tagSuggestions.map((item) => item.id)).toEqual(["sg-low"]);
    expect(dropped.dirtyQuestionIds.has("q-1")).toBe(false);
    // 不存在的建议是空操作。
    expect(run(dropped, { type: "REMOVE_TAG_SUGGESTION", questionId: "q-1", suggestionId: "nope" })).toBe(
      dropped,
    );
  });

  it("SET_SECTION_SUBJECT_REVIEW 镜像回执；同值是空操作；MERGE 取服务端的值", () => {
    const state = initReviewState(tagPayload());
    const cleared = run(state, {
      type: "SET_SECTION_SUBJECT_REVIEW",
      sectionId: "s-1",
      subjectNeedsReview: false,
    });
    expect(cleared.sections["s-1"]?.subjectNeedsReview).toBe(false);
    expect(
      run(cleared, { type: "SET_SECTION_SUBJECT_REVIEW", sectionId: "s-1", subjectNeedsReview: false }),
    ).toBe(cleared);
    const merged = run(cleared, { type: "MERGE_SERVER_QUESTIONS", payload: tagPayload() });
    expect(merged.sections["s-1"]?.subjectNeedsReview).toBe(true);
  });
});

describe("10d：列表顺序 / 筛选 / 键盘切题", () => {
  // HYDRATED 的列表顺序：s-1 [q-1 冲突, q-2 一致(已通过，折叠组)]，s-2 [q-3 仅视觉, q-4 无一致性]，s-3 空节。
  it("questionListOrder 与 QuestionList 的渲染顺序一致；筛选口径", () => {
    expect(questionListOrder(HYDRATED)).toEqual(["q-1", "q-2", "q-3", "q-4"]);
    expect(questionListOrder(HYDRATED, "pending")).toEqual(["q-1", "q-3", "q-4"]);
    expect(questionListOrder(HYDRATED, "conflict")).toEqual(["q-1"]);
    expect(questionListOrder(HYDRATED, "diagnosed")).toEqual([]);

    const withDiagnostics = {
      ...HYDRATED,
      diagnostics: [
        diagnostic({ kind: "vision_extra", questionId: "q-4" }),
        diagnostic({ kind: "swallowed_question", questionId: "q-1" }),
        diagnostic({ kind: "page_without_boxes", pageNumber: 2 }),
      ],
    };
    expect([...diagnosedQuestionIds(withDiagnostics)].sort()).toEqual(["q-1", "q-4"]);
    expect(questionListOrder(withDiagnostics, "diagnosed")).toEqual(["q-1", "q-4"]);
    // 默认读 state.listFilter。
    expect(questionListOrder({ ...HYDRATED, listFilter: "conflict" })).toEqual(["q-1"]);
  });

  it("questionListGroups：all 保留空节，其余筛选只留有命中的节；both_agree 分进折叠组", () => {
    const all = questionListGroups(HYDRATED);
    expect(all.map((group) => group.section.id)).toEqual(["s-1", "s-2", "s-3"]);
    const first = all[0]!;
    expect(first.expanded.map((question) => question.id)).toEqual(["q-1"]);
    expect(first.agreed.map((question) => question.id)).toEqual(["q-2"]);
    expect(first.total).toBe(2);

    const conflict = questionListGroups(HYDRATED, "conflict");
    expect(conflict.map((group) => group.section.id)).toEqual(["s-1"]);
    // 节题数仍是未筛选前的总数。
    expect(conflict[0]!.total).toBe(2);
  });

  it("adjacentQuestionId：上一道 / 下一道，到头返回 null，不回绕", () => {
    expect(adjacentQuestionId(HYDRATED, "q-1", 1)).toBe("q-2");
    expect(adjacentQuestionId(HYDRATED, "q-2", 1)).toBe("q-3");
    expect(adjacentQuestionId(HYDRATED, "q-3", -1)).toBe("q-2");
    expect(adjacentQuestionId(HYDRATED, "q-4", 1)).toBeNull();
    expect(adjacentQuestionId(HYDRATED, "q-1", -1)).toBeNull();
    // 没有当前题：↓ 取第一道、↑ 取最后一道。
    expect(adjacentQuestionId(HYDRATED, null, 1)).toBe("q-1");
    expect(adjacentQuestionId(HYDRATED, null, -1)).toBe("q-4");
  });

  it("adjacentQuestionId 在筛选后的列表里走；当前题被筛掉时从它在完整列表里的位置往下找", () => {
    const pending = { ...HYDRATED, listFilter: "pending" as const };
    expect(adjacentQuestionId(pending, "q-1", 1)).toBe("q-3"); // 跳过已通过的 q-2
    // q-2 不在「待审」里：↓ 找它后面第一道可见的，↑ 找前面第一道。
    expect(adjacentQuestionId(pending, "q-2", 1)).toBe("q-3");
    expect(adjacentQuestionId(pending, "q-2", -1)).toBe("q-1");
    const conflict = { ...HYDRATED, listFilter: "conflict" as const };
    expect(adjacentQuestionId(conflict, "q-3", 1)).toBeNull();
    expect(adjacentQuestionId(conflict, "q-3", -1)).toBe("q-1");
    // 筛选为空时什么都不选。
    expect(adjacentQuestionId({ ...HYDRATED, listFilter: "diagnosed" }, "q-1", 1)).toBeNull();
  });

  it("nextUnapprovedQuestionId：当前题之后第一道未通过的，跳过已通过、到尾回绕、全通过返回 null", () => {
    const order = questionListOrder(HYDRATED);
    expect(nextUnapprovedQuestionId(HYDRATED, order, "q-1")).toBe("q-3"); // q-2 已通过
    expect(nextUnapprovedQuestionId(HYDRATED, order, "q-4")).toBe("q-1"); // 回绕
    // 当前题本身永远不算候选（哪怕它还没通过）。
    const onlyOneLeft = run(
      run(HYDRATED, { type: "PATCH_QUESTION_FIELD", questionId: "q-3", field: "status", value: "approved" }),
      { type: "PATCH_QUESTION_FIELD", questionId: "q-4", field: "status", value: "approved" },
    );
    expect(nextUnapprovedQuestionId(onlyOneLeft, order, "q-1")).toBeNull();
    // 当前题不在顺序里（被筛掉了）：从头找。
    expect(nextUnapprovedQuestionId(HYDRATED, ["q-2", "q-3", "q-4"], "q-1")).toBe("q-3");
    expect(nextUnapprovedQuestionId(HYDRATED, [], "q-1")).toBeNull();
  });

  it("nextUnapprovedQuestionId 用通过之前拍下的顺序：「待审」筛选下刚通过的题已从列表消失也能接着走", () => {
    const pending = { ...HYDRATED, listFilter: "pending" as const };
    const before = questionListOrder(pending); // [q-1, q-3, q-4]
    const approved = run(pending, {
      type: "PATCH_QUESTION_FIELD",
      questionId: "q-3",
      field: "status",
      value: "approved",
    });
    expect(questionListOrder(approved)).toEqual(["q-1", "q-4"]);
    expect(nextUnapprovedQuestionId(approved, before, "q-3")).toBe("q-4");
  });
});

describe("10d：页面框线的状态色与题号标签", () => {
  it("questionBoxStatus：已通过或两路一致为 done，冲突为 conflict，其余为 pending", () => {
    expect(questionBoxStatus({ status: "approved", consistency: "conflict" })).toBe("done");
    expect(questionBoxStatus({ status: "pending", consistency: "both_agree" })).toBe("done");
    expect(questionBoxStatus({ status: "pending", consistency: "conflict" })).toBe("conflict");
    expect(questionBoxStatus({ status: "needs_attention", consistency: "vision_only" })).toBe("pending");
    expect(questionBoxStatus({ status: "pending", consistency: null })).toBe("pending");
  });

  it("sectionShortTag 取节标签里的序号", () => {
    expect(sectionShortTag("一、选择题")).toBe("一");
    expect(sectionShortTag("十二．综合")).toBe("十二");
    expect(sectionShortTag("第二部分 阅读理解")).toBe("二");
    expect(sectionShortTag("第Ⅱ卷（非选择题）")).toBe("Ⅱ");
    expect(sectionShortTag("Ⅲ. 写作")).toBe("Ⅲ");
    expect(sectionShortTag("Part b Listening")).toBe("B");
    expect(sectionShortTag("（三）实验题")).toBe("三");
    expect(sectionShortTag("3. 解答题")).toBe("3");
    expect(sectionShortTag("听力")).toBeNull();
    expect(sectionShortTag("阅读理解")).toBeNull();
  });

  function labelTexts(state: ReviewState): Record<string, string> {
    return Object.fromEntries(
      Object.entries(questionBoxLabels(state)).map(([id, label]) => [id, label.text]),
    );
  }

  function duplicatePayload(labels: [string, string]): Payload {
    return makePayload({
      sections: [
        wireSection({
          id: "s-a",
          label: labels[0],
          questions: [
            wireQuestion({ id: "a-1", sectionId: "s-a", number: "1" }),
            wireQuestion({ id: "a-2", sectionId: "s-a", number: "2" }),
          ],
        }),
        wireSection({
          id: "s-b",
          label: labels[1],
          questions: [
            wireQuestion({ id: "b-1", sectionId: "s-b", number: " 1 " }),
            wireQuestion({ id: "b-9", sectionId: "s-b", number: "9" }),
          ],
        }),
      ],
    });
  }

  it("sectionShortName 取去掉序号与括注后的名字（≤4 字，「…题」去掉「题」）；不含汉字时不取", () => {
    expect(sectionShortName("一、选择题")).toBe("选择");
    expect(sectionShortName("二、填空题（每题 4 分，共 16 分）")).toBe("填空");
    expect(sectionShortName("第二部分 阅读理解")).toBe("阅读理解");
    expect(sectionShortName("三．解答题")).toBe("解答");
    expect(sectionShortName("听力")).toBe("听力");
    expect(sectionShortName("完形填空与短文改错")).toBe("完形填空");
    expect(sectionShortName("第Ⅱ卷（非选择题）")).toBeNull();
    expect(sectionShortName("Part B Listening")).toBeNull();
    expect(sectionShortName("")).toBeNull();
  });

  it("questionBoxLabels：题号全卷唯一时就是题号；跨节同号时加节简称（优先用简名）", () => {
    expect(labelTexts(HYDRATED)).toEqual({ "q-1": "1", "q-2": "2", "q-3": "3", "q-4": "4" });
    const state = initReviewState(duplicatePayload(["一、选择题", "二、填空题"]));
    expect(labelTexts(state)).toEqual({ "a-1": "选择·1", "a-2": "2", "b-1": "填空·1", "b-9": "9" });
    // 节简称单独给出（框上画成独立小块）；题号去掉首尾空白。
    expect(questionBoxLabels(state)["b-1"]).toEqual({ sectionTag: "填空", number: "1", text: "填空·1" });
    expect(questionBoxLabels(state)["a-2"]).toEqual({ sectionTag: null, number: "2", text: "2" });
  });

  it("questionBoxLabels：各节学科互不相同时优先用学科（真卷：路径 A 推断的节名取不出简名）", () => {
    const payload = duplicatePayload(["英语部分", "第2节（结构推断）"]);
    payload.sections[0]!.subject = "英语";
    payload.sections[1]!.subject = "语文";
    expect(labelTexts(initReviewState(payload))).toEqual({ "a-1": "英语·1", "a-2": "2", "b-1": "语文·1", "b-9": "9" });
    // 学科相同（或缺失）时这一级不用，退回简名/序号/序位。
    payload.sections[1]!.subject = "英语";
    expect(labelTexts(initReviewState(payload))["b-1"]).not.toBe("英语·1");
  });

  it("questionBoxLabels：简名撞车 → 序号；序号也撞车或取不出 → 序位编号", () => {
    // 两个卷各有一节「选择题」：简名撞了，序号「一」「二」可用。
    expect(labelTexts(initReviewState(duplicatePayload(["一、选择题", "二、选择题"])))["b-1"]).toBe("二·1");
    // 英文节名没有简名，用序号。
    expect(labelTexts(initReviewState(duplicatePayload(["Part A", "Part B"])))["a-1"]).toBe("A·1");
    // 简名、序号都撞：序位编号。
    const collided = labelTexts(initReviewState(duplicatePayload(["一、选择题", "一、选择题（二）"])));
    expect(collided["a-1"]).toBe("1·1");
    expect(collided["b-1"]).toBe("2·1");
    // 都取不出：序位编号；不涉及同号的题照旧只写题号。
    const untagged = labelTexts(initReviewState(duplicatePayload(["Listening", "Reading"])));
    expect(untagged["a-1"]).toBe("1·1");
    expect(untagged["b-1"]).toBe("2·1");
    expect(untagged["b-9"]).toBe("9");
  });

  it("nearestQuestionForGap：题号小于缺号的最大者优先，否则大于缺号的最小者；空节 / 无节返回 null", () => {
    // s-2：q-3(3)、q-4(4)。
    expect(nearestQuestionForGap(HYDRATED, "s-2", 5)).toBe("q-4");
    expect(nearestQuestionForGap(HYDRATED, "s-2", 2)).toBe("q-3");
    expect(nearestQuestionForGap(HYDRATED, "s-3", 1)).toBeNull();
    expect(nearestQuestionForGap(HYDRATED, null, 1)).toBeNull();
    const letters = run(HYDRATED, { type: "PATCH_QUESTION_FIELD", questionId: "q-3", field: "number", value: "甲" });
    const both = run(letters, { type: "PATCH_QUESTION_FIELD", questionId: "q-4", field: "number", value: "乙" });
    expect(nearestQuestionForGap(both, "s-2", 5)).toBe("q-3"); // 题号都不是数字 → 列表里第一道
  });
});

// ---------------------------------------------------------------------------
// docs/rebuild/10d §三：共用材料
// ---------------------------------------------------------------------------

type WireMaterialOut = components["schemas"]["MaterialOut"];

function wireMaterial(
  overrides: Partial<WireMaterialOut> & Pick<WireMaterialOut, "id" | "sectionId" | "questionIds">,
): WireMaterialOut {
  return {
    content: "阅读下面的材料，完成 3～4 题。",
    ordinal: 0,
    origin: "leading",
    pageNumber: 1,
    regions: [{ pageNumber: 1, bbox: { x: 8, y: 48, width: 84, height: 10 } }],
    ...overrides,
  };
}

/** s-2 带一则材料 m-1，成员顺序故意与一致性排序相反（q-4 在前）。 */
function materialPayload(): Payload {
  const payload = basePayload();
  const s2 = payload.sections[1]!;
  s2.materials = [wireMaterial({ id: "m-1", sectionId: "s-2", questionIds: ["q-4", "q-3"] })];
  wireQ(payload, "q-4").materialId = "m-1";
  wireQ(payload, "q-4").materialOrder = 0;
  wireQ(payload, "q-3").materialId = "m-1";
  wireQ(payload, "q-3").materialOrder = 1;
  return payload;
}

describe("10d §三：共用材料的注水与动作", () => {
  it("hydrate：材料按节顺序 × ordinal 建表，成员顺序保留；缺字段的旧载荷没有材料", () => {
    const payload = materialPayload();
    payload.sections[0]!.materials = [
      wireMaterial({ id: "m-b", sectionId: "s-1", ordinal: 2, questionIds: ["q-2"] }),
      wireMaterial({ id: "m-a", sectionId: "s-1", ordinal: 1, questionIds: ["q-1"], regions: [] }),
    ];
    const state = initReviewState(payload);
    expect(state.materialOrder).toEqual(["m-a", "m-b", "m-1"]);
    expect(state.materials["m-1"]?.questionIds).toEqual(["q-4", "q-3"]);
    expect(state.materials["m-a"]?.regions).toEqual([]);
    expect(q(state, "q-4").materialId).toBe("m-1");
    expect(q(state, "q-3").materialOrder).toBe(1);
    expect(HYDRATED.materialOrder).toEqual([]);
    expect(q(HYDRATED, "q-1").materialId).toBeNull();
    expect(state.selectedMaterialId).toBeNull();
  });

  it("SELECT_MATERIAL：选中材料、当前页跟到首段框；选中任一道题就清掉；null 退出", () => {
    const state = initReviewState(materialPayload());
    const selected = run(state, { type: "SELECT_MATERIAL", materialId: "m-1" });
    expect(selected.selectedMaterialId).toBe("m-1");
    expect(selected.currentPage).toBe(1);
    // 选中题不变（右栏换成材料面板而已）。
    expect(selected.selectedQuestionId).toBe(state.selectedQuestionId);
    expect(run(selected, { type: "SELECT_QUESTION", questionId: "q-3" }).selectedMaterialId).toBeNull();
    expect(run(selected, { type: "SELECT_MATERIAL", materialId: null }).selectedMaterialId).toBeNull();
    expect(run(state, { type: "SELECT_MATERIAL", materialId: "nope" })).toBe(state);
  });

  it("APPLY_SERVER_MATERIAL：新建的材料并进来；改成员时被移出的题回到普通题、新成员写上归属", () => {
    const state = initReviewState(basePayload());
    const created = run(state, {
      type: "APPLY_SERVER_MATERIAL",
      material: wireMaterial({ id: "m-9", sectionId: "s-2", questionIds: ["q-3", "q-4"], origin: "manual" }),
    });
    expect(created.materialOrder).toEqual(["m-9"]);
    expect(q(created, "q-3").materialId).toBe("m-9");
    expect(q(created, "q-4").materialOrder).toBe(1);
    // 不标脏：回执就是已落库的权威状态。
    expect(created.dirtyQuestionIds.size).toBe(0);

    const trimmed = run(created, {
      type: "APPLY_SERVER_MATERIAL",
      material: wireMaterial({ id: "m-9", sectionId: "s-2", questionIds: ["q-4"], content: "改过的正文" }),
    });
    expect(trimmed.materials["m-9"]?.content).toBe("改过的正文");
    expect(q(trimmed, "q-3").materialId).toBeNull();
    expect(q(trimmed, "q-3").materialOrder).toBeNull();
    expect(q(trimmed, "q-4").materialOrder).toBe(0);
    expect(trimmed.materialOrder).toEqual(["m-9"]);
  });

  it("REMOVE_MATERIAL：删掉材料、成员回到普通题、选中的材料清掉", () => {
    const selected = run(initReviewState(materialPayload()), { type: "SELECT_MATERIAL", materialId: "m-1" });
    const removed = run(selected, { type: "REMOVE_MATERIAL", materialId: "m-1" });
    expect(removed.materials).toEqual({});
    expect(removed.materialOrder).toEqual([]);
    expect(q(removed, "q-3").materialId).toBeNull();
    expect(q(removed, "q-4").materialId).toBeNull();
    expect(removed.selectedMaterialId).toBeNull();
    expect(run(removed, { type: "REMOVE_MATERIAL", materialId: "m-1" })).toBe(removed);
  });

  it("MERGE：材料取服务端的新一份；脏题也跟上材料归属；选中的材料被拆了就退出", () => {
    const state = run(
      run(initReviewState(materialPayload()), { type: "SELECT_MATERIAL", materialId: "m-1" }),
      { type: "PATCH_QUESTION_FIELD", questionId: "q-3", field: "stem", value: "正在改" },
    );
    const merged = run(state, { type: "MERGE_SERVER_QUESTIONS", payload: basePayload() });
    expect(merged.materialOrder).toEqual([]);
    expect(merged.selectedMaterialId).toBeNull();
    // q-3 是脏题：正文保留本地，材料归属跟服务端（已经不在材料里了）。
    expect(q(merged, "q-3").stem).toBe("正在改");
    expect(q(merged, "q-3").materialId).toBeNull();

    const kept = run(
      run(initReviewState(materialPayload()), { type: "SELECT_MATERIAL", materialId: "m-1" }),
      { type: "MERGE_SERVER_QUESTIONS", payload: materialPayload() },
    );
    expect(kept.selectedMaterialId).toBe("m-1");
  });
});

describe("10d §三：列表分组与键盘里的共用材料", () => {
  it("材料排在节内最前、成员按 material_order；成员不再出现在普通题与「已一致」组里", () => {
    const state = initReviewState(materialPayload());
    const groups = questionListGroups(state);
    const s2 = groups.find((group) => group.section.id === "s-2")!;
    expect(s2.materials.map((item) => item.material.id)).toEqual(["m-1"]);
    expect(s2.materials[0]!.members.map((question) => question.id)).toEqual(["q-4", "q-3"]);
    expect(s2.expanded).toEqual([]);
    expect(s2.agreed).toEqual([]);
    expect(s2.total).toBe(2);
    expect(questionListOrder(state)).toEqual(["q-1", "q-2", "q-4", "q-3"]);
  });

  it("筛选对成员同样生效；成员被筛光的材料不显示", () => {
    const state = initReviewState(materialPayload());
    // 冲突筛选：只有 q-1；s-2 的材料成员都不是冲突 → 整节不显示。
    const conflict = questionListGroups(state, "conflict");
    expect(conflict.map((group) => group.section.id)).toEqual(["s-1"]);
    // 待审：q-3、q-4 都没通过 → 材料照常显示两道成员。
    const pending = questionListGroups(state, "pending").find((group) => group.section.id === "s-2")!;
    expect(pending.materials[0]!.members.map((question) => question.id)).toEqual(["q-4", "q-3"]);
    // 通过一道成员后，「待审」里材料只剩另一道，但它仍不掉回普通题。
    const oneApproved = run(state, {
      type: "PATCH_QUESTION_FIELD",
      questionId: "q-4",
      field: "status",
      value: "approved",
    });
    const after = questionListGroups(oneApproved, "pending").find((group) => group.section.id === "s-2")!;
    expect(after.materials[0]!.members.map((question) => question.id)).toEqual(["q-3"]);
    expect(after.expanded).toEqual([]);
  });

  it("questionNextToMaterial：↓ 是第一道可见成员，↑ 是它前面那一道", () => {
    const state = initReviewState(materialPayload());
    expect(questionNextToMaterial(state, "m-1", 1)).toBe("q-4");
    expect(questionNextToMaterial(state, "m-1", -1)).toBe("q-2");
    expect(questionNextToMaterial(state, "nope", 1)).toBeNull();
    // 成员都被筛掉：退回「没有当前题」规则（↓ 取第一道可见的）。
    expect(questionNextToMaterial({ ...state, listFilter: "conflict" }, "m-1", 1)).toBe("q-1");
  });

  it("materialExcerpt：一行摘要，压掉空白、超长截断，空正文给占位", () => {
    expect(materialExcerpt("  阅读下面的材料，\n回答问题。 ")).toBe("阅读下面的材料， 回答问题。");
    expect(materialExcerpt("一二三四五六七八九十", 4)).toBe("一二三四…");
    expect(materialExcerpt("   ")).toBe("（正文为空）");
  });
});

// ---------------------------------------------------------------------------
// docs/rebuild/10e §四：待绑定图片 / 答案区 / 几何空操作
// ---------------------------------------------------------------------------

type WireLoose = components["schemas"]["LooseImageOut"];

function wireLoose(overrides: Partial<WireLoose> & Pick<WireLoose, "id">): WireLoose {
  return {
    pageNumber: 1,
    bbox: { x: 15, y: 46, width: 69, height: 5 },
    status: "pending",
    reason: "after_answer",
    candidates: [],
    boundQuestionId: null,
    boundMaterialId: null,
    boundAssetId: null,
    ...overrides,
  };
}

/**
 * 三张图：第 2 页 q-3 / q-4 之间一张 `pending`（候选 wire 顺序故意「上一题」在前，推荐下一题 q-4）；第 1 页一张
 * `ignored`；第 1 页更靠上一张已绑到 q-1（建出的图就是 q-1 的 `a-stem`）。
 */
function loosePayload(): Payload {
  const payload = basePayload();
  payload.looseImages = [
    wireLoose({
      id: "li-2",
      pageNumber: 2,
      bbox: { x: 10, y: 40, width: 60, height: 8 },
      candidates: [
        { questionId: "q-3", sectionId: "s-2", number: "3", relation: "before", suggested: false },
        { questionId: "q-4", sectionId: "s-2", number: "4", relation: "after", suggested: true },
      ],
    }),
    wireLoose({ id: "li-ignored", pageNumber: 1, bbox: { x: 10, y: 70, width: 30, height: 5 }, status: "ignored" }),
    wireLoose({
      id: "li-bound",
      pageNumber: 1,
      bbox: { x: 10, y: 50, width: 30, height: 5 },
      status: "bound",
      reason: "cued_next_stem",
      boundQuestionId: "q-1",
      boundAssetId: "a-stem",
    }),
  ];
  return payload;
}

/** q-1 在第 1 页带一块自动答案区（紧接在题框下面）。 */
function answerPayload(): Payload {
  const payload = basePayload();
  wireQ(payload, "q-1").regions = [
    wireRegion({ id: "r-1a", pageNumber: 1, source: "auto_text", bbox: { x: 8, y: 8, width: 84, height: 30 } }),
  ];
  wireQ(payload, "q-1").answerRegions = [
    { pageNumber: 1, bbox: { x: 8, y: 40, width: 84, height: 10 }, source: "auto_text" },
  ];
  return payload;
}

function answerOn(state: ReviewState, questionId: string, pageNumber: number) {
  const found = q(state, questionId).answerRegions.find((region) => region.pageNumber === pageNumber);
  if (!found) throw new Error(`题目 ${questionId} 第 ${pageNumber} 页没有答案区`);
  return found;
}

describe("10e §四.1：待绑定图片的注水与选择器", () => {
  it("hydrate：按页码 × 自上而下排；候选「下一题」在前；三种状态都在；旧载荷没有待绑定图片", () => {
    const state = initReviewState(loosePayload());
    expect(state.looseImageOrder).toEqual(["li-bound", "li-ignored", "li-2"]);
    expect(state.looseImages["li-2"]?.candidates.map((item) => [item.relation, item.questionId])).toEqual([
      ["after", "q-4"],
      ["before", "q-3"],
    ]);
    expect(pendingLooseImages(state).map((image) => image.id)).toEqual(["li-2"]);
    expect([...looseImagesByAssetId(state).entries()].map(([assetId, image]) => [assetId, image.id])).toEqual([
      ["a-stem", "li-bound"],
    ]);
    expect(HYDRATED.looseImageOrder).toEqual([]);
    expect(HYDRATED.selectedLooseImageId).toBeNull();
  });

  it("looseImageSectionId：取「下一题」所在节，没有则取「上一题」的；没有候选为 null", () => {
    const state = initReviewState(loosePayload());
    expect(looseImageSectionId(state, state.looseImages["li-2"]!)).toBe("s-2");
    expect(
      looseImageSectionId(state, {
        candidates: [{ questionId: "q-1", sectionId: "s-1", number: "1", relation: "before", suggested: false }],
      }),
    ).toBe("s-1");
    expect(looseImageSectionId(state, state.looseImages["li-ignored"]!)).toBeNull();
  });

  it("SELECT_LOOSE_IMAGE：打开面板、当前页跟到图所在页、清掉材料与题图选中；选中任一道题就关掉；null 退出", () => {
    const state = run(initReviewState(loosePayload()), { type: "SELECT_ASSET", questionId: "q-1", assetId: "a-stem" });
    const opened = run(state, { type: "SELECT_LOOSE_IMAGE", looseImageId: "li-2" });
    expect(opened.selectedLooseImageId).toBe("li-2");
    expect(opened.currentPage).toBe(2);
    expect(opened.selectedAssetId).toBeNull();
    expect(opened.boxMode).toBe("region");
    expect(opened.selectedQuestionId).toBe("q-1"); // 选中题不动
    expect(run(opened, { type: "SELECT_QUESTION", questionId: "q-3" }).selectedLooseImageId).toBeNull();
    expect(run(opened, { type: "SELECT_LOOSE_IMAGE", looseImageId: null }).selectedLooseImageId).toBeNull();
    const closed = run(opened, { type: "SELECT_LOOSE_IMAGE", looseImageId: null });
    expect(run(closed, { type: "SELECT_LOOSE_IMAGE", looseImageId: null })).toBe(closed);
    expect(run(opened, { type: "SELECT_LOOSE_IMAGE", looseImageId: "nope" })).toBe(opened);
  });

  it("APPLY_SERVER_LOOSE_IMAGE 绑到题：状态变 bound、归属题先挂上一张没有 URL 的题图；不标脏，别的题原对象不动", () => {
    const state = initReviewState(loosePayload());
    const bound = run(state, {
      type: "APPLY_SERVER_LOOSE_IMAGE",
      looseImage: wireLoose({
        ...state.looseImages["li-2"]!,
        status: "bound",
        boundQuestionId: "q-4",
        boundAssetId: "a-new",
      }),
    });
    expect(bound.looseImages["li-2"]?.status).toBe("bound");
    expect(pendingLooseImages(bound)).toEqual([]);
    const asset = q(bound, "q-4").assets.find((item) => item.id === "a-new");
    expect(asset).toMatchObject({
      role: "question",
      page: 2,
      pageId: "p-2",
      url: null,
      source: "rendered_crop",
      bbox: { x: 10, y: 40, width: 60, height: 8 },
    });
    expect(bound.dirtyQuestionIds.size).toBe(0);
    expect(bound.questions["q-3"]).toBe(state.questions["q-3"]);
    expect(looseImagesByAssetId(bound).get("a-new")?.id).toBe("li-2");
  });

  it("APPLY_SERVER_LOOSE_IMAGE 撤销：绑定建出的图从归属题上拿掉；它正被选中时回到题框模式", () => {
    const state = run(initReviewState(loosePayload()), { type: "SELECT_ASSET", questionId: "q-1", assetId: "a-stem" });
    const unbound = run(state, {
      type: "APPLY_SERVER_LOOSE_IMAGE",
      looseImage: wireLoose({ ...state.looseImages["li-bound"]!, status: "pending", boundQuestionId: null, boundAssetId: null }),
    });
    expect(unbound.looseImages["li-bound"]?.status).toBe("pending");
    expect(q(unbound, "q-1").assets.some((item) => item.id === "a-stem")).toBe(false);
    expect(unbound.selectedAssetId).toBeNull();
    expect(unbound.boxMode).toBe("region");
    expect(unbound.dirtyQuestionIds.size).toBe(0);
    expect(pendingLooseImages(unbound).map((image) => image.id)).toEqual(["li-bound", "li-2"]);
  });

  it("APPLY_SERVER_LOOSE_IMAGE 绑成材料的图：材料先挂上这张图；撤销时拿掉", () => {
    const payload = materialPayload();
    payload.looseImages = loosePayload().looseImages;
    const state = initReviewState(payload);
    expect(state.materials["m-1"]?.assets).toEqual([]);
    const bound = run(state, {
      type: "APPLY_SERVER_LOOSE_IMAGE",
      looseImage: wireLoose({ ...state.looseImages["li-2"]!, status: "bound", boundMaterialId: "m-1", boundAssetId: "ma-1" }),
    });
    expect(bound.materials["m-1"]?.assets).toEqual([
      { id: "ma-1", pageNumber: 2, bbox: { x: 10, y: 40, width: 60, height: 8 }, url: null },
    ]);
    const unbound = run(bound, {
      type: "APPLY_SERVER_LOOSE_IMAGE",
      looseImage: wireLoose({ ...bound.looseImages["li-2"]!, status: "pending", boundMaterialId: null, boundAssetId: null }),
    });
    expect(unbound.materials["m-1"]?.assets).toEqual([]);
  });

  it("hydrate：材料的图映射成 {id, pageNumber, bbox, url} 并按页 × 自上而下排", () => {
    const payload = materialPayload();
    payload.sections[1]!.materials![0]!.assets = [
      { id: "ma-2", pageNumber: 2, bbox: { x: 1, y: 30, width: 5, height: 5 }, imageUrl: "https://minio.local/ma-2.jpg" },
      { id: "ma-1", pageNumber: 2, bbox: { x: 1, y: 10, width: 5, height: 5 } },
    ];
    const state = initReviewState(payload);
    expect(state.materials["m-1"]?.assets.map((asset) => [asset.id, asset.url])).toEqual([
      ["ma-1", null],
      ["ma-2", "https://minio.local/ma-2.jpg"],
    ]);
  });

  it("MERGE：待绑定图片取服务端的新一份；面板开着的那张还在就保留，没了就关", () => {
    const opened = run(initReviewState(loosePayload()), { type: "SELECT_LOOSE_IMAGE", looseImageId: "li-2" });
    const next = loosePayload();
    next.looseImages = next.looseImages!.map((image) => (image.id === "li-ignored" ? { ...image, status: "pending" } : image));
    const merged = run(opened, { type: "MERGE_SERVER_QUESTIONS", payload: next });
    expect(merged.looseImages["li-ignored"]?.status).toBe("pending");
    expect(merged.selectedLooseImageId).toBe("li-2");
    const gone = loosePayload();
    gone.looseImages = gone.looseImages!.filter((image) => image.id !== "li-2");
    expect(run(opened, { type: "MERGE_SERVER_QUESTIONS", payload: gone }).selectedLooseImageId).toBeNull();
  });
});

describe("10e §四.4：答案区可拖动", () => {
  it("SELECT_ANSWER_BOX：选中答案区（boxMode answer、当前页跟过去）；那一页没有答案区是空操作", () => {
    const state = run(initReviewState(answerPayload()), { type: "SELECT_QUESTION", questionId: "q-3" });
    const selected = run(state, { type: "SELECT_ANSWER_BOX", questionId: "q-1", pageNumber: 1 });
    expect(selected.selectedQuestionId).toBe("q-1");
    expect(selected.boxMode).toBe("answer");
    expect(selected.currentPage).toBe(1);
    expect(run(state, { type: "SELECT_ANSWER_BOX", questionId: "q-1", pageNumber: 2 })).toBe(state);
  });

  it("按下答案区（START_DRAG answer）就是选中它；拖动走 PATCH_ANSWER_BOX：进脏标记、整段翻 manual、题框不动", () => {
    const state = initReviewState(answerPayload());
    const answer = answerOn(state, "q-1", 1);
    const started = run(state, {
      type: "START_DRAG",
      drag: { mode: "move", questionId: "q-1", targetKind: "answer", targetId: answer.id, pageNumber: 1, box: answer.bbox },
    });
    expect(started.boxMode).toBe("answer");
    expect(started.dirtyQuestionIds.size).toBe(0); // 只是按下：什么都没改

    const box = { x: 8, y: 44, width: 84, height: 12 };
    const moved = run(started, { type: "PATCH_ANSWER_BOX", questionId: "q-1", pageNumber: 1, box });
    expect(answerOn(moved, "q-1", 1)).toEqual({ id: "answer:q-1:1", pageNumber: 1, bbox: box, source: "manual" });
    expect(moved.dirtyQuestionIds.has("q-1")).toBe(true);
    expect(moved.adjustedQuestionIds.has("q-1")).toBe(false); // 「按新题框重新识别」只看题框
    expect(moved.drag?.box).toEqual(box);
    expect(q(moved, "q-1").regions).toBe(q(state, "q-1").regions);
    expect(regionOn(moved, "q-1", 1).source).toBe("auto_text");

    // PATCH_BOX 在拖答案区时也落到答案区上（拖拽链路里 targetKind 说了算）。
    const viaBox = run(started, { type: "PATCH_BOX", box });
    expect(answerOn(viaBox, "q-1", 1).bbox).toEqual(box);
    expect(regionOn(viaBox, "q-1", 1).bbox).toEqual(regionOn(state, "q-1", 1).bbox);
  });

  it("几何没变的 PATCH_ANSWER_BOX / PATCH_BOX 是空操作：原 state、不标脏、不翻 manual（从没拖过的自动框不会被 PUT）", () => {
    const state = initReviewState(answerPayload());
    const answer = answerOn(state, "q-1", 1);
    expect(run(state, { type: "PATCH_ANSWER_BOX", questionId: "q-1", pageNumber: 1, box: { ...answer.bbox } })).toBe(state);

    const region = regionOn(state, "q-1", 1);
    const dragging = run(state, {
      type: "START_DRAG",
      drag: { mode: "move", questionId: "q-1", targetKind: "region", targetId: region.id, pageNumber: 1, box: region.bbox },
    });
    const same = run(dragging, { type: "PATCH_BOX", box: { ...region.bbox, x: region.bbox.x + 1e-9 } });
    expect(same).toBe(dragging);
    expect(same.dirtyQuestionIds.size).toBe(0);
    expect(regionOn(same, "q-1", 1).source).toBe("auto_text");

    const asset = assetOf(state, "q-1", "a-stem");
    const assetMode = run(state, { type: "SELECT_ASSET", questionId: "q-1", assetId: "a-stem" });
    expect(run(assetMode, { type: "PATCH_BOX", box: { ...asset.bbox } })).toBe(assetMode);
  });

  it("ADD_ANSWER_REGION：默认落在题框最后一段所在页、紧贴题框下沿；进脏标记并选中；那一页已有就只选中", () => {
    const state = initReviewState(answerPayload());
    // q-3 的题框在第 1、2 页（第 2 页那段 y=50 高 30）→ 答案区落第 2 页 y = 81。
    const added = run(state, { type: "ADD_ANSWER_REGION", questionId: "q-3" });
    expect(q(added, "q-3").answerRegions).toEqual([
      { id: "answer:q-3:2", pageNumber: 2, bbox: { x: 5, y: 81, width: 80, height: 12 }, source: "manual" },
    ]);
    expect(added.dirtyQuestionIds.has("q-3")).toBe(true);
    expect(added.selectedQuestionId).toBe("q-3");
    expect(added.boxMode).toBe("answer");
    expect(added.currentPage).toBe(2);
    const again = run(added, { type: "ADD_ANSWER_REGION", questionId: "q-3" });
    expect(q(again, "q-3").answerRegions).toHaveLength(1);
    expect(again.boxMode).toBe("answer");
  });

  it("defaultAnswerBBox：没有题框 → 页面中部；贴底的题框之下放不下 → 整体上移到页内", () => {
    expect(defaultAnswerBBox({ regions: [] }, 1)).toEqual({ x: 8, y: 50, width: 84, height: 12 });
    const low = { regions: [{ ...regionOn(HYDRATED, "q-1", 1), bbox: { x: 8, y: 70, width: 84, height: 25 } }] };
    expect(defaultAnswerBBox(low, 1)).toEqual({ x: 8, y: 88, width: 84, height: 12 });
  });

  it("REMOVE_ANSWER_REGION 与答案区模式下的 DELETE_SELECTED：只删当前页那块答案区，题框不动；编辑对象回到题框", () => {
    const state = run(initReviewState(answerPayload()), { type: "SELECT_ANSWER_BOX", questionId: "q-1", pageNumber: 1 });
    const deleted = run(state, { type: "DELETE_SELECTED" });
    expect(q(deleted, "q-1").answerRegions).toEqual([]);
    expect(q(deleted, "q-1").regions).toHaveLength(1);
    expect(deleted.dirtyQuestionIds.has("q-1")).toBe(true);
    expect(deleted.boxMode).toBe("region");
    expect(run(deleted, { type: "REMOVE_ANSWER_REGION", questionId: "q-1", pageNumber: 1 })).toBe(deleted);
  });

  it("投影：拖答案区的第一帧之后，数据侧连对象身份都不换（逐帧不重渲染列表 / 编辑器）", () => {
    const state = initReviewState(answerPayload());
    const answer = answerOn(state, "q-1", 1);
    let view = run(state, {
      type: "START_DRAG",
      drag: { mode: "move", questionId: "q-1", targetKind: "answer", targetId: answer.id, pageNumber: 1, box: answer.bbox },
    });
    let data = projectReviewState(state, view);
    view = run(view, { type: "PATCH_ANSWER_BOX", questionId: "q-1", pageNumber: 1, box: { ...answer.bbox, y: 41 } });
    data = projectReviewState(data, view); // 第一帧：标脏 + 翻 manual，是真的数据变化
    const afterFirstFrame = data;
    view = run(view, { type: "PATCH_ANSWER_BOX", questionId: "q-1", pageNumber: 1, box: { ...answer.bbox, y: 42 } });
    expect(projectReviewState(afterFirstFrame, view)).toBe(afterFirstFrame);
  });

  it("MERGE：答案区模式下这一页的答案区在服务端没了 → 回到题框模式", () => {
    const state = run(initReviewState(answerPayload()), { type: "SELECT_ANSWER_BOX", questionId: "q-1", pageNumber: 1 });
    const next = answerPayload();
    wireQ(next, "q-1").answerRegions = [];
    expect(run(state, { type: "MERGE_SERVER_QUESTIONS", payload: next }).boxMode).toBe("region");
    expect(run(state, { type: "MERGE_SERVER_QUESTIONS", payload: answerPayload() }).boxMode).toBe("answer");
  });
});

describe("10e：框几何的比较（保存时哪个 part 要 PUT）", () => {
  const a = { pageNumber: 1, bbox: { x: 8, y: 8, width: 84, height: 36 } };
  const b = { pageNumber: 2, bbox: { x: 8, y: 2, width: 84, height: 20 } };

  it("按页码对齐：顺序不同不算改动；浮点噪声（≤1e-6）不算改动", () => {
    expect(sameBoxesByPage([a, b], [b, a])).toBe(true);
    expect(sameBoxesByPage([{ ...a, bbox: { ...a.bbox, y: 8 + 1e-9 } }], [a])).toBe(true);
    expect(sameBoxesByPage([], [])).toBe(true);
  });

  it("换页、改框、增删一块都算改动", () => {
    expect(sameBoxesByPage([a], [b])).toBe(false);
    expect(sameBoxesByPage([{ ...a, bbox: { ...a.bbox, height: 37 } }], [a])).toBe(false);
    expect(sameBoxesByPage([a, b], [a])).toBe(false);
    expect(sameBoxesByPage([], [a])).toBe(false);
  });
});

describe("10e §四.4：答案区模式与翻页", () => {
  it("答案区模式下翻到一页没有这道题的答案区：编辑对象回到题框；翻回有答案区的页（或本来就在题框模式）不动", () => {
    const state = run(initReviewState(answerPayload()), { type: "SELECT_ANSWER_BOX", questionId: "q-1", pageNumber: 1 });
    expect(run(state, { type: "SET_CURRENT_PAGE", pageNumber: 1 }).boxMode).toBe("answer");
    const turned = run(state, { type: "SET_CURRENT_PAGE", pageNumber: 2 });
    expect(turned.boxMode).toBe("region");
    expect(turned.currentPage).toBe(2);
    expect(run(HYDRATED, { type: "SET_CURRENT_PAGE", pageNumber: 2 }).boxMode).toBe("region");
    // 删除键此刻删的是题框那一页的框，不会空转。
    expect(run(turned, { type: "DELETE_SELECTED" })).toBe(turned); // q-1 在第 2 页没有题框：真正的空操作
  });
});

// ---------------------------------------------------------------------------
// docs/rebuild/10e §八.2：左栏「题图绑定」、勾选清单、图的当前框（决策 32 修订、37、38）
// ---------------------------------------------------------------------------

/**
 * 在主夹具上加一节「四、阅读理解」（s-4，第 2 页，第 9~15 题；wire 顺序故意打乱）：
 * - li-a：第 10、11 题之间的一张（上一题 q-10、下一题 q-11 推荐）→ 清单 10~14、默认勾 11、12；
 * - li-m：已绑成材料 m-4（成员 q-11、q-12）的图，材料里那张图被拖过（ma-4 的框与待绑定时不同）；
 * - li-q：已绑到 q-1 的图（建出的是 a-stem）；li-x：已忽略的图（第 1 页最上）。
 */
function bindingPayload(): Payload {
  const payload = basePayload();
  const numbers = ["12", "9", "15", "10", "11", "14", "13"];
  const questions = numbers.map((number) =>
    wireQuestion({
      id: `q-${number}`,
      sectionId: "s-4",
      number,
      pageNumber: 2,
      stem: `第 ${number} 题题干`,
      regions: [
        wireRegion({ id: `r-${number}`, pageNumber: 2, bbox: { x: 8, y: Number(number) * 5, width: 70, height: 4 } }),
      ],
    }),
  );
  payload.sections.push(
    wireSection({
      id: "s-4",
      label: "四、阅读理解",
      ordinal: 4,
      pageFrom: 2,
      pageTo: 2,
      questions,
      materials: [
        {
          id: "m-4",
          sectionId: "s-4",
          ordinal: 0,
          content: "",
          pageNumber: 2,
          regions: [],
          origin: "manual",
          questionIds: ["q-11", "q-12"],
          assets: [{ id: "ma-4", pageNumber: 2, bbox: { x: 20, y: 30, width: 40, height: 10 } }],
        },
      ],
    }),
  );
  wireQ(payload, "q-11").materialId = "m-4";
  wireQ(payload, "q-12").materialId = "m-4";
  payload.looseImages = [
    wireLoose({
      id: "li-a",
      pageNumber: 2,
      bbox: { x: 15, y: 52, width: 60, height: 2 },
      candidates: [
        { questionId: "q-10", sectionId: "s-4", number: "10", relation: "before", suggested: false },
        { questionId: "q-11", sectionId: "s-4", number: "11", relation: "after", suggested: true },
      ],
    }),
    wireLoose({
      id: "li-m",
      pageNumber: 2,
      bbox: { x: 15, y: 20, width: 60, height: 8 },
      status: "bound",
      boundMaterialId: "m-4",
      boundAssetId: "ma-4",
    }),
    wireLoose({ id: "li-q", pageNumber: 1, bbox: { x: 10, y: 50, width: 30, height: 5 }, status: "bound", boundQuestionId: "q-1", boundAssetId: "a-stem" }),
    wireLoose({ id: "li-x", pageNumber: 1, bbox: { x: 10, y: 5, width: 30, height: 5 }, status: "ignored" }),
  ];
  return payload;
}

describe("10e §八.2：题图绑定的选择器", () => {
  it("looseImageRailItems：全部三种状态按页码 × 自上而下；已绑定写出目标（材料写成员题号并标 viaMaterial）", () => {
    const state = initReviewState(bindingPayload());
    expect(
      looseImageRailItems(state).map((item) => [item.image.id, item.image.status, item.targetLabel, item.viaMaterial]),
    ).toEqual([
      ["li-x", "ignored", null, false],
      ["li-q", "bound", "第 1 题", false],
      ["li-m", "bound", "第 11、12 题", true],
      ["li-a", "pending", null, false],
    ]);
    expect(looseImageRailItems(HYDRATED)).toEqual([]);
  });

  it("looseImageTargetQuestionIds / looseImageTargetLabel：题 → 那一道；材料 → 成员（material_order）；材料还没到本地 → 「共用材料」", () => {
    const state = initReviewState(bindingPayload());
    expect(looseImageTargetQuestionIds(state, state.looseImages["li-m"]!)).toEqual(["q-11", "q-12"]);
    expect(looseImageTargetQuestionIds(state, state.looseImages["li-q"]!)).toEqual(["q-1"]);
    expect(looseImageTargetQuestionIds(state, state.looseImages["li-a"]!)).toEqual([]);
    const fresh = { ...state.looseImages["li-a"]!, status: "bound" as const, boundMaterialId: "m-new", boundAssetId: "ma-new" };
    expect(looseImageTargetQuestionIds(state, fresh)).toEqual([]);
    expect(looseImageTargetLabel(state, fresh)).toBe("共用材料");
    expect(looseImageTargetLabel(state, state.looseImages["li-x"]!)).toBeNull();
  });

  it("questionsInPaperOrder：分节按 sectionOrder、节内按题号（不是列表的一致性顺序）", () => {
    const state = initReviewState(bindingPayload());
    expect(questionsInPaperOrder(state).map((question) => question.number)).toEqual([
      "1", "2", "3", "4", "9", "10", "11", "12", "13", "14", "15",
    ]);
  });

  it("looseImageChoices：本节从「上一题」起到「下一题」之后第 3 题（卷面顺序），候选带关系与「推荐」", () => {
    const state = initReviewState(bindingPayload());
    const choices = looseImageChoices(state, state.looseImages["li-a"]!);
    expect(choices.map((choice) => [choice.question.number, choice.relation, choice.suggested])).toEqual([
      ["10", "before", false],
      ["11", "after", true],
      ["12", null, false],
      ["13", null, false],
      ["14", null, false],
    ]);
    expect(LOOSE_CHOICE_TAIL).toBe(3);
  });

  it("looseImageChoices 的边界：只有「下一题」从它起算、节尾截断；只有「上一题」只列它；没有候选为空；别节的候选放最前", () => {
    const state = initReviewState(bindingPayload());
    const onlyAfter = looseImageChoices(state, {
      candidates: [{ questionId: "q-13", sectionId: "s-4", number: "13", relation: "after", suggested: false }],
    });
    expect(onlyAfter.map((choice) => choice.question.number)).toEqual(["13", "14", "15"]);
    const onlyBefore = looseImageChoices(state, {
      candidates: [{ questionId: "q-15", sectionId: "s-4", number: "15", relation: "before", suggested: false }],
    });
    expect(onlyBefore.map((choice) => choice.question.number)).toEqual(["15"]);
    expect(looseImageChoices(state, { candidates: [] })).toEqual([]);
    // 节首的图：「上一题」是上一节（s-2）的最后一道，放最前；本节从「下一题」起。
    const leading = looseImageChoices(state, {
      candidates: [
        { questionId: "q-4", sectionId: "s-2", number: "4", relation: "before", suggested: false },
        { questionId: "q-9", sectionId: "s-4", number: "9", relation: "after", suggested: false },
      ],
    });
    expect(leading.map((choice) => [choice.question.id, choice.relation])).toEqual([
      ["q-4", "before"],
      ["q-9", "after"],
      ["q-10", null],
      ["q-11", null],
      ["q-12", null],
    ]);
  });

  it("looseImageDefaultSelection：待绑定 → 下一题 + 再下一题；已绑定 → 当前所属的题；已忽略 / 没有下一题 → 不预勾", () => {
    const state = initReviewState(bindingPayload());
    expect(looseImageDefaultSelection(state, state.looseImages["li-a"]!)).toEqual(["q-11", "q-12"]);
    expect(looseImageDefaultSelection(state, state.looseImages["li-m"]!)).toEqual(["q-11", "q-12"]);
    expect(looseImageDefaultSelection(state, state.looseImages["li-q"]!)).toEqual(["q-1"]);
    expect(looseImageDefaultSelection(state, state.looseImages["li-x"]!)).toEqual([]);
    const last = {
      ...state.looseImages["li-a"]!,
      candidates: [{ questionId: "q-15", sectionId: "s-4", number: "15", relation: "after" as const, suggested: false }],
    };
    expect(looseImageDefaultSelection(state, last)).toEqual(["q-15"]);
    const noAfter = {
      ...state.looseImages["li-a"]!,
      candidates: [{ questionId: "q-15", sectionId: "s-4", number: "15", relation: "before" as const, suggested: false }],
    };
    expect(looseImageDefaultSelection(state, noAfter)).toEqual([]);
  });

  it("looseImageCurrentBox：已绑定取建出的那张图（题图被拖过就是拖过之后的框 / 材料的图）；找不到或未绑定取自己的框", () => {
    const state = initReviewState(bindingPayload());
    expect(looseImageCurrentBox(state, state.looseImages["li-m"]!)).toEqual({
      pageNumber: 2,
      bbox: { x: 20, y: 30, width: 40, height: 10 },
    });
    expect(looseImageCurrentBox(state, state.looseImages["li-q"]!)).toEqual({
      pageNumber: 1,
      bbox: { x: 12.344, y: 8.445, width: 33.124, height: 15.975 },
    });
    // 拖动那张题图：当前框跟着走。
    const dragged = run(run(state, { type: "SELECT_ASSET", questionId: "q-1", assetId: "a-stem" }), {
      type: "START_DRAG",
      drag: { mode: "move", questionId: "q-1", targetKind: "asset", targetId: "a-stem", pageNumber: 1, box: assetOf(state, "q-1", "a-stem").bbox },
    });
    const moved = run(dragged, { type: "PATCH_BOX", box: { x: 30, y: 60, width: 33.124, height: 15.975 } });
    expect(looseImageCurrentBox(moved, moved.looseImages["li-q"]!).bbox).toEqual({ x: 30, y: 60, width: 33.124, height: 15.975 });
    expect(looseImageCurrentBox(state, state.looseImages["li-a"]!)).toEqual({ pageNumber: 2, bbox: { x: 15, y: 52, width: 60, height: 2 } });
    const missing = { ...state.looseImages["li-a"]!, status: "bound" as const, boundQuestionId: "q-9", boundAssetId: "nope" };
    expect(looseImageCurrentBox(state, missing).bbox).toEqual({ x: 15, y: 52, width: 60, height: 2 });
  });
});

// ---------------------------------------------------------------------------
// 回归：选项差异是 [key, content] 二元组，采纳后必须落成 {key, content}（否则保存 422、入库卡住）
// ---------------------------------------------------------------------------

describe("normalizeOptions", () => {
  it("二元组与对象两种形状都收成 {key, content}；content 缺失记空串，key 为空的丢弃", () => {
    expect(
      normalizeOptions([
        ["A", ""],
        ["B", "乙"],
        { key: "C", content: "丙" },
        { key: "D" },
        ["", "无键"],
        null,
        "E",
      ]),
    ).toEqual([
      { key: "A", content: "" },
      { key: "B", content: "乙" },
      { key: "C", content: "丙" },
      { key: "D", content: "" },
    ]);
  });

  it("不是数组 → null（调用方保留原选项）；空数组 → 空选项", () => {
    expect(normalizeOptions(null)).toBeNull();
    expect(normalizeOptions("A B")).toBeNull();
    expect(normalizeOptions([])).toEqual([]);
  });
});

describe("采纳选项差异", () => {
  function withOptionsDiff(): ReviewState {
    const question = q(HYDRATED, "q-1");
    const next: ReviewQuestion = {
      ...question,
      options: [{ key: "A", content: "A" }],
      fieldDiffs: [
        {
          field: "options",
          textValue: [
            ["A", ""],
            ["B", "乙"],
          ],
          visionValue: [["A", "A"]],
          similarity: 0,
          suspicious: false,
          resolution: null,
        },
      ],
    };
    return { ...HYDRATED, questions: { ...HYDRATED.questions, "q-1": next } };
  }

  it("RESOLVE_CONFLICT_FIELD 用文字层：选项落成对象数组，不是二元组", () => {
    const next = run(withOptionsDiff(), {
      type: "RESOLVE_CONFLICT_FIELD",
      questionId: "q-1",
      field: "options",
      resolution: "text",
    });
    expect(q(next, "q-1").options).toEqual([
      { key: "A", content: "" },
      { key: "B", content: "乙" },
    ]);
  });

  it("ADOPT_ALL 用视觉：同样落成对象数组", () => {
    const next = run(withOptionsDiff(), { type: "ADOPT_ALL", source: "vision" });
    expect(q(next, "q-1").options).toEqual([{ key: "A", content: "A" }]);
  });
});

// ---------------------------------------------------------------------------
// docs/rebuild/10f §六：同一道题合并显示
// ---------------------------------------------------------------------------

type WireSource = components["schemas"]["QuestionSourceOut"];

function wireSource(questionId: string, documentId: string, over: Partial<WireSource> = {}): WireSource {
  return {
    questionId,
    documentId,
    documentName: "2021答案.pdf",
    sectionLabel: "数学部分",
    number: "1",
    uploadedAt: "2026-09-27T02:49:00Z",
    sourceRemoved: false,
    origin: "original",
    generatedFrom: null,
    hasAnswer: true,
    ...over,
  };
}

const MERGE_TARGET = {
  questionId: "q-old",
  source: wireSource("q-old", "doc-old"),
  hasAnswer: true,
  displayAfterMerge: "this" as const,
};

/** q-1 入库后会合并（`mergeTarget`）；q-2 已在组里（非主版本）；q-3 标过不合并。 */
function mergePayload(): Payload {
  const payload = basePayload();
  wireQ(payload, "q-1").mergeTarget = MERGE_TARGET;
  const q2 = wireQ(payload, "q-2");
  q2.sources = [wireSource("q-old", "doc-old"), wireSource("q-2", "doc-1", { number: "2" })];
  q2.merge = { groupId: "g-1", mainQuestionId: "q-old", isMain: false, pinned: false, answersDisagree: true };
  wireQ(payload, "q-3").mergeOptOut = true;
  return payload;
}

/** 一道题的 `QuestionOut` 回执（审核组合的题是它的超集）。 */
function receiptOf(payload: Payload, id: string, over: Partial<WireQuestionOut>): WireQuestionOut {
  return { ...wireQ(payload, id), ...over };
}

describe("10f §六：合并状态的注水、MERGE 与回执", () => {
  it("注水：四个字段原样映射，不持有载荷里的对象；旧服务端不给时为空 / null / false", () => {
    const payload = mergePayload();
    const legacy = wireQ(payload, "q-4") as Partial<WireQ>;
    delete legacy.sources;
    delete legacy.mergeOptOut;
    const state = initReviewState(payload);

    expect(q(state, "q-1").mergeTarget).toEqual(MERGE_TARGET);
    expect(q(state, "q-1").mergeTarget).not.toBe(MERGE_TARGET);
    expect(q(state, "q-1").mergeTarget?.source).not.toBe(MERGE_TARGET.source);
    expect(q(state, "q-1").merge).toBeNull();

    expect(q(state, "q-2").merge).toEqual(wireQ(payload, "q-2").merge);
    expect(q(state, "q-2").sources.map((source) => source.questionId)).toEqual(["q-old", "q-2"]);
    expect(q(state, "q-2").sources[0]).not.toBe(wireQ(payload, "q-2").sources?.[0]);
    expect(q(state, "q-2").mergeTarget).toBeNull();

    expect(q(state, "q-3").mergeOptOut).toBe(true);
    expect(q(state, "q-4")).toMatchObject({ sources: [], merge: null, mergeTarget: null, mergeOptOut: false });
  });

  it("MERGE：脏题保留本地的编辑，但合并状态跟服务端（它没有本地编辑态）", () => {
    const dirty = run(initReviewState(mergePayload()), {
      type: "PATCH_QUESTION_FIELD",
      questionId: "q-1",
      field: "stem",
      value: "本地改过的题干",
    });
    const next = mergePayload();
    wireQ(next, "q-1").mergeTarget = null;
    wireQ(next, "q-1").mergeOptOut = true;
    wireQ(next, "q-1").stem = "服务端题干";
    const merged = run(dirty, { type: "MERGE_SERVER_QUESTIONS", payload: next });
    expect(q(merged, "q-1").stem).toBe("本地改过的题干");
    expect(q(merged, "q-1").mergeTarget).toBeNull();
    expect(q(merged, "q-1").mergeOptOut).toBe(true);
    expect(merged.dirtyQuestionIds.has("q-1")).toBe(true);
  });

  it("「不是同一道题」的回执：置 mergeOptOut、清掉 mergeTarget；不标脏、不动选中项与保存态", () => {
    const payload = mergePayload();
    const base = run(initReviewState(payload), { type: "SELECT_QUESTION", questionId: "q-1" });
    const next = run(base, {
      type: "APPLY_SERVER_QUESTION_MERGE",
      question: receiptOf(payload, "q-1", { mergeOptOut: true, merge: null, sources: [wireSource("q-1", "doc-1")] }),
    });
    expect(q(next, "q-1").mergeOptOut).toBe(true);
    expect(q(next, "q-1").mergeTarget).toBeNull();
    expect(q(next, "q-1").sources.map((source) => source.questionId)).toEqual(["q-1"]);
    // 题目正文照旧是本地这一份（回执只动合并状态）。
    expect(q(next, "q-1").stem).toBe(q(base, "q-1").stem);
    expect(next.dirtyQuestionIds.size).toBe(0);
    expect(next.selectedQuestionId).toBe("q-1");
    expect(next.saveState).toBe(base.saveState);
  });

  it("「设为主版本」「拆开」的回执：换掉 merge / sources；回执没有 mergeTarget 时本地的原样保留；本地没有这道题时原样返回", () => {
    const payload = mergePayload();
    const base = initReviewState(payload);
    const main = run(base, {
      type: "APPLY_SERVER_QUESTION_MERGE",
      question: receiptOf(payload, "q-2", {
        merge: { groupId: "g-1", mainQuestionId: "q-2", isMain: true, pinned: true, answersDisagree: true },
      }),
    });
    expect(q(main, "q-2").merge).toMatchObject({ isMain: true, pinned: true, mainQuestionId: "q-2" });

    const split = run(main, {
      type: "APPLY_SERVER_QUESTION_MERGE",
      question: receiptOf(payload, "q-2", { merge: null, mergeOptOut: true, sources: [wireSource("q-2", "doc-1")] }),
    });
    expect(q(split, "q-2")).toMatchObject({ merge: null, mergeOptOut: true, mergeTarget: null });

    // 与合并无关的回执（没有标过、不在组里）：mergeTarget 不被凭空清掉。
    const untouched = run(base, {
      type: "APPLY_SERVER_QUESTION_MERGE",
      question: receiptOf(payload, "q-1", { merge: null, mergeOptOut: false }),
    });
    expect(q(untouched, "q-1").mergeTarget).toEqual(MERGE_TARGET);

    expect(
      run(base, { type: "APPLY_SERVER_QUESTION_MERGE", question: receiptOf(payload, "q-1", { id: "q-gone" }) }),
    ).toBe(base);
  });

  it("投影：合并状态变了，数据侧的那道题跟着换（不会被当成几何差异抹掉）", () => {
    const payload = mergePayload();
    const base = initReviewState(payload);
    const next = run(base, {
      type: "APPLY_SERVER_QUESTION_MERGE",
      question: receiptOf(payload, "q-1", { mergeOptOut: true }),
    });
    const projected = projectReviewState(base, next);
    expect(projected).not.toBe(base);
    expect(projected.questions["q-1"]).toBe(next.questions["q-1"]);
    expect(projected.questions["q-2"]).toBe(base.questions["q-2"]);

    // 逐个字段单独变（其余三个保持同一身份）也都算数据变化。
    const q1 = q(base, "q-1");
    const variants: Array<Partial<ReviewQuestion>> = [
      { sources: [...q1.sources] },
      { merge: { groupId: "g-9", mainQuestionId: "q-1", isMain: true, pinned: false, answersDisagree: false } },
      { mergeTarget: null },
      { mergeOptOut: true },
    ];
    for (const patch of variants) {
      const changed: ReviewState = { ...base, questions: { ...base.questions, "q-1": { ...q1, ...patch } } };
      expect(projectReviewState(base, changed).questions["q-1"]).toMatchObject(patch);
    }
  });
});

describe("10f §六：合并的选择器", () => {
  it("mergeTargetQuestions：有 mergeTarget 的题，卷面顺序（不看列表的一致性排序）", () => {
    const payload = mergePayload();
    wireQ(payload, "q-4").mergeTarget = MERGE_TARGET;
    const state = initReviewState(payload);
    expect(mergeTargetQuestions(state).map((question) => question.id)).toEqual(["q-1", "q-4"]);
    expect(mergeTargetQuestions(HYDRATED)).toEqual([]);
  });

  it("otherQuestionSources：去掉这道题自己，其余顺序照服务端", () => {
    const state = initReviewState(mergePayload());
    expect(otherQuestionSources(q(state, "q-2")).map((source) => source.questionId)).toEqual(["q-old"]);
    expect(otherQuestionSources(q(state, "q-1"))).toEqual([]);
  });
});
