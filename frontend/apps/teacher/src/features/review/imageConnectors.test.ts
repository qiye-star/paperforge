/**
 * `imageConnectors.ts` —— 题图 → 题目连线的几何（docs/rebuild/10e §八.2.3，决策 38）。纯计算，不需要 DOM。
 */
import { describe, expect, it } from "vitest";

import { RAIL_GAP, RAIL_MIN, polylinePoints } from "./answerConnectors";
import {
  IMAGE_MARKER_MAX_X,
  imageConnectorActive,
  imageConnectorsByPage,
  looseImageConnectors,
} from "./imageConnectors";
import type { BBox, ReviewAsset, ReviewLooseImage, ReviewMaterial, ReviewQuestion, ReviewState } from "./reviewMachine";

type ConnectorState = Pick<ReviewState, "looseImages" | "looseImageOrder" | "questions" | "materials">;

function question(id: string, regions: Array<[page: number, bbox: BBox]>, assets: ReviewAsset[] = []): ReviewQuestion {
  return {
    id,
    sectionId: "s-1",
    number: id.replace("q-", ""),
    type: "single",
    stem: "",
    options: null,
    answer: "",
    answerSource: null,
    answerStatus: "present",
    analysis: "",
    score: 3,
    page: regions[0]?.[0] ?? 1,
    bbox: regions[0]?.[1] ?? { x: 0, y: 0, width: 0, height: 0 },
    regions: regions.map(([pageNumber, bbox], position) => ({
      id: `${id}:r${position}`,
      pageId: `p-${pageNumber}`,
      pageNumber,
      bbox,
      position,
      source: "auto_text",
    })),
    answerRegions: [],
    assets,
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
  };
}

function asset(id: string, page: number, bbox: BBox): ReviewAsset {
  return {
    id,
    role: "question",
    optionKey: null,
    kind: "figure",
    source: "rendered_crop",
    label: "",
    pageId: `p-${page}`,
    page,
    bbox,
    url: null,
    nativeWidth: null,
    nativeHeight: null,
    position: 0,
    cropKey: null,
    createdAt: "",
  };
}

function loose(overrides: Partial<ReviewLooseImage> & Pick<ReviewLooseImage, "id">): ReviewLooseImage {
  return {
    pageNumber: 12,
    bbox: { x: 15, y: 40, width: 60, height: 10 },
    status: "bound",
    reason: "after_answer",
    candidates: [],
    boundQuestionId: null,
    boundMaterialId: null,
    boundAssetId: null,
    ...overrides,
  };
}

function material(id: string, questionIds: string[], assets: ReviewMaterial["assets"] = []): ReviewMaterial {
  return {
    id,
    sectionId: "s-1",
    ordinal: 0,
    content: "",
    pageNumber: 12,
    regions: [],
    origin: "manual",
    questionIds,
    assets,
  };
}

function stateOf(
  images: ReviewLooseImage[],
  questions: ReviewQuestion[],
  materials: ReviewMaterial[] = [],
): ConnectorState {
  return {
    looseImages: Object.fromEntries(images.map((image) => [image.id, image])),
    looseImageOrder: images.map((image) => image.id),
    questions: Object.fromEntries(questions.map((item) => [item.id, item])),
    materials: Object.fromEntries(materials.map((item) => [item.id, item])),
  };
}

/** 第 12 页：图（右沿 75、中线 45），第 11 题（右沿 92、中线 60）、第 12 题（右沿 88、中线 80）。 */
const Q11 = question("q-11", [[12, { x: 8, y: 55, width: 84, height: 10 }]]);
const Q12 = question("q-12", [[12, { x: 8, y: 75, width: 80, height: 10 }]]);

describe("looseImageConnectors", () => {
  it("同一页、绑到一道题：右侧括号形——图右沿居中 → 竖轨 → 题框右沿居中；竖轨在两者右沿中靠右那个再往右 RAIL_GAP", () => {
    const image = loose({ id: "li-1", boundQuestionId: "q-11", boundAssetId: "a-1" });
    const [segment, ...rest] = looseImageConnectors(stateOf([image], [Q11]), image);
    expect(rest).toEqual([]);
    expect(segment).toMatchObject({ looseImageId: "li-1", questionId: "q-11", pageNumber: 12, continuesToPage: null });
    expect(polylinePoints(segment!.points)).toBe(`75,45 ${92 + RAIL_GAP},45 ${92 + RAIL_GAP},60 92,60`);
    expect(segment!.targetQuestionIds).toEqual(["q-11"]);
    expect(segment!.materialId).toBeNull();
  });

  it("绑成共用材料的图：连到每道成员题，共用一条竖轨（取图与全部目标框右沿中最靠右的那个）", () => {
    const image = loose({ id: "li-m", boundMaterialId: "m-1", boundAssetId: "ma-1" });
    const state = stateOf([image], [Q11, Q12], [material("m-1", ["q-11", "q-12"])]);
    const segments = looseImageConnectors(state, image);
    const rail = 92 + RAIL_GAP;
    expect(segments.map((segment) => [segment.questionId, polylinePoints(segment.points)])).toEqual([
      ["q-11", `75,45 ${rail},45 ${rail},60 92,60`],
      ["q-12", `75,45 ${rail},45 ${rail},80 88,80`],
    ]);
    expect(segments.every((segment) => segment.materialId === "m-1")).toBe(true);
    expect(segments[0]!.targetQuestionIds).toEqual(["q-11", "q-12"]);
  });

  it("竖轨钳在 100 - RAIL_MIN 以内（框贴着右页边）", () => {
    const wide = question("q-11", [[12, { x: 5, y: 55, width: 95, height: 10 }]]);
    const image = loose({ id: "li-1", boundQuestionId: "q-11" });
    const [segment] = looseImageConnectors(stateOf([image], [wide]), image);
    expect(segment!.points[1]![0]).toBe(100 - RAIL_MIN);
    expect(segment!.points[2]![0]).toBe(100 - RAIL_MIN);
  });

  it("目标在后面的页上：图所在页连到页底并标「↓ 第 N 页」（标记离右页边不太近），目标页从页顶连进题框右沿", () => {
    const next = question("q-13", [[13, { x: 8, y: 10, width: 84, height: 20 }]]);
    const image = loose({ id: "li-1", boundQuestionId: "q-13" });
    const segments = looseImageConnectors(stateOf([image], [next]), image);
    expect(segments.map((segment) => [segment.pageNumber, polylinePoints(segment.points), segment.continuesToPage, segment.direction])).toEqual([
      [12, `75,45 ${75 + RAIL_GAP},45 ${75 + RAIL_GAP},100`, 13, "down"],
      [13, `${92 + RAIL_GAP},0 ${92 + RAIL_GAP},20 92,20`, null, null],
    ]);
    expect(segments[0]!.markerX).toBe(75 + RAIL_GAP);

    const edge = question("q-13", [[13, { x: 8, y: 10, width: 84, height: 20 }]]);
    const rightImage = loose({ id: "li-2", boundQuestionId: "q-13", bbox: { x: 40, y: 40, width: 58, height: 10 } });
    const [down] = looseImageConnectors(stateOf([rightImage], [edge]), rightImage);
    expect(down!.markerX).toBe(IMAGE_MARKER_MAX_X);
  });

  it("目标在前面的页上：连到页顶并标「↑ 第 N 页」，目标页从页底上来", () => {
    const previous = question("q-10", [[11, { x: 8, y: 70, width: 80, height: 20 }]]);
    const image = loose({ id: "li-1", boundQuestionId: "q-10" });
    const segments = looseImageConnectors(stateOf([image], [previous]), image);
    expect(segments.map((segment) => [segment.pageNumber, polylinePoints(segment.points), segment.continuesToPage, segment.direction])).toEqual([
      [12, `75,45 ${75 + RAIL_GAP},45 ${75 + RAIL_GAP},0`, 11, "up"],
      [11, `${88 + RAIL_GAP},100 ${88 + RAIL_GAP},80 88,80`, null, null],
    ]);
  });

  it("材料的成员跨页：本页的直接连、后面页上的合成一条连到页底（标最近的一页）", () => {
    const q13 = question("q-13", [[13, { x: 8, y: 10, width: 80, height: 10 }]]);
    const q14 = question("q-14", [[14, { x: 8, y: 10, width: 80, height: 10 }]]);
    const image = loose({ id: "li-m", boundMaterialId: "m-1" });
    const state = stateOf([image], [Q11, q13, q14], [material("m-1", ["q-11", "q-13", "q-14"])]);
    const byPage = imageConnectorsByPage(state);
    expect(byPage.get(12)?.map((segment) => [segment.key, segment.continuesToPage])).toEqual([
      ["li-m:q-11:12", null],
      ["li-m:12:down", 13],
    ]);
    // 同页有目标时，连到页底的那一段与它共用竖轨。
    expect(byPage.get(12)?.[1]?.points[1]?.[0]).toBe(92 + RAIL_GAP);
    expect(byPage.get(13)?.map((segment) => segment.questionId)).toEqual(["q-13"]);
    expect(byPage.get(14)?.map((segment) => segment.questionId)).toEqual(["q-14"]);
  });

  it("用图的当前框：题图被拖过就从拖过之后的框出发；材料的图用材料那张图的框", () => {
    const dragged = question("q-11", [[12, { x: 8, y: 55, width: 84, height: 10 }]], [asset("a-1", 12, { x: 20, y: 10, width: 30, height: 10 })]);
    const image = loose({ id: "li-1", boundQuestionId: "q-11", boundAssetId: "a-1" });
    const [segment] = looseImageConnectors(stateOf([image], [dragged]), image);
    expect(segment!.points[0]).toEqual([50, 15]);

    const mImage = loose({ id: "li-m", boundMaterialId: "m-1", boundAssetId: "ma-1" });
    const state = stateOf([mImage], [Q11], [material("m-1", ["q-11"], [{ id: "ma-1", pageNumber: 12, bbox: { x: 10, y: 20, width: 20, height: 4 }, url: null }])]);
    expect(looseImageConnectors(state, mImage)[0]!.points[0]).toEqual([30, 22]);
  });

  it("不画：待绑定 / 已忽略、目标题不在本地、目标题没有框；目标题框取图所在页那段，没有则取之后最近的一段", () => {
    expect(looseImageConnectors(stateOf([], [Q11]), loose({ id: "p", status: "pending" }))).toEqual([]);
    expect(looseImageConnectors(stateOf([], [Q11]), loose({ id: "i", status: "ignored" }))).toEqual([]);
    expect(looseImageConnectors(stateOf([], [Q11]), loose({ id: "b", boundQuestionId: "q-404" }))).toEqual([]);
    const boxless = question("q-11", []);
    expect(looseImageConnectors(stateOf([], [boxless]), loose({ id: "b", boundQuestionId: "q-11" }))).toEqual([]);
    const spanning = question("q-11", [
      [11, { x: 8, y: 80, width: 80, height: 20 }],
      [13, { x: 8, y: 0, width: 80, height: 10 }],
      [14, { x: 8, y: 0, width: 80, height: 10 }],
    ]);
    const segments = looseImageConnectors(stateOf([], [spanning]), loose({ id: "b", boundQuestionId: "q-11" }));
    expect(segments.map((segment) => [segment.pageNumber, segment.direction])).toEqual([
      [12, "down"],
      [13, null],
    ]);
  });
});

describe("imageConnectorActive", () => {
  const segment = { looseImageId: "li-m", targetQuestionIds: ["q-11", "q-12"], materialId: "m-1" };
  const none = { looseImageId: null, questionId: null, materialId: null };

  it("选中这张图、它绑定的任一道题、或它绑成的材料时加粗；别的都不", () => {
    expect(imageConnectorActive(segment, none)).toBe(false);
    expect(imageConnectorActive(segment, { ...none, looseImageId: "li-m" })).toBe(true);
    expect(imageConnectorActive(segment, { ...none, looseImageId: "li-other", questionId: "q-11" })).toBe(false);
    expect(imageConnectorActive(segment, { ...none, questionId: "q-12" })).toBe(true);
    expect(imageConnectorActive(segment, { ...none, questionId: "q-13" })).toBe(false);
    expect(imageConnectorActive(segment, { ...none, materialId: "m-1" })).toBe(true);
    expect(imageConnectorActive({ ...segment, materialId: null }, { ...none, materialId: "m-1" })).toBe(false);
  });
});
