/**
 * `answerConnectors.ts` —— 题框 → 答案区连线的几何（docs/rebuild/10e §四.3，决策 36）。纯计算，不需要 DOM。
 */
import { describe, expect, it } from "vitest";

import { connectorsByPage, polylinePoints, questionConnectors, RAIL_MIN } from "./answerConnectors";
import type { ReviewAnswerRegion, ReviewQuestion, ReviewRegion } from "./reviewMachine";

type ConnectorInput = Pick<ReviewQuestion, "id" | "regions" | "answerRegions" | "status" | "consistency">;

function region(pageNumber: number, bbox: ReviewRegion["bbox"], source: ReviewRegion["source"] = "auto_text"): ReviewRegion {
  return { id: `r-${pageNumber}`, pageId: `p-${pageNumber}`, pageNumber, bbox, position: 0, source };
}

function answer(
  pageNumber: number,
  bbox: ReviewAnswerRegion["bbox"],
  source: ReviewAnswerRegion["source"] = "auto_text",
): ReviewAnswerRegion {
  return { id: `answer:q:${pageNumber}`, pageNumber, bbox, source };
}

function question(overrides: Partial<ConnectorInput>): ConnectorInput {
  return {
    id: "q-1",
    regions: [],
    answerRegions: [],
    status: "pending",
    consistency: "both_agree",
    ...overrides,
  };
}

describe("questionConnectors", () => {
  it("同一页：左侧括号形——题框左沿居中 → 竖轨 → 答案区左沿居中（百分比坐标）", () => {
    const [segment, ...rest] = questionConnectors(
      question({
        regions: [region(1, { x: 10, y: 10, width: 60, height: 20 })],
        answerRegions: [answer(1, { x: 20, y: 40, width: 40, height: 10 })],
      }),
    );
    expect(rest).toEqual([]);
    expect(segment).toMatchObject({ pageNumber: 1, continuesToPage: null });
    expect(polylinePoints(segment!.points)).toBe("10,20 8.4,20 8.4,45 20,45");
  });

  it("答案区在下一页：本页连到页底（标记第 N 页），答案区所在页从页顶连进来", () => {
    const segments = questionConnectors(
      question({
        regions: [region(6, { x: 8, y: 70, width: 84, height: 25 })],
        answerRegions: [answer(7, { x: 10, y: 12, width: 80, height: 20 })],
      }),
    );
    expect(segments.map((s) => [s.pageNumber, polylinePoints(s.points), s.continuesToPage])).toEqual([
      [6, "8,82.5 6.4,82.5 6.4,100", 7],
      [7, "8.4,0 8.4,22 10,22", null],
    ]);
    expect(segments[0]!.markerX).toBe(6.4);
  });

  it("题面跨页：从不晚于答案区那一页的最后一段题框连过去", () => {
    const segments = questionConnectors(
      question({
        regions: [
          region(6, { x: 8, y: 70, width: 84, height: 30 }),
          region(7, { x: 8, y: 0, width: 60, height: 10 }),
        ],
        answerRegions: [answer(7, { x: 8, y: 14, width: 84, height: 10 })],
      }),
    );
    expect(segments).toHaveLength(1);
    expect(segments[0]!.pageNumber).toBe(7);
    expect(polylinePoints(segments[0]!.points)).toBe("8,5 6.4,5 6.4,19 8,19");
  });

  it("没有答案区 / 题框全在答案区之后的页上：不画", () => {
    expect(questionConnectors(question({ regions: [region(1, { x: 0, y: 0, width: 10, height: 10 })] }))).toEqual([]);
    expect(
      questionConnectors(
        question({
          regions: [region(3, { x: 0, y: 0, width: 10, height: 10 })],
          answerRegions: [answer(2, { x: 0, y: 50, width: 10, height: 10 })],
        }),
      ),
    ).toEqual([]);
  });

  it("颜色随题框状态（已通过 / 一致绿、冲突橙、其余灰）；任一端是 auto_vision 画虚线", () => {
    const base = {
      regions: [region(1, { x: 0, y: 0, width: 10, height: 10 })],
      answerRegions: [answer(1, { x: 0, y: 20, width: 10, height: 10 })],
    };
    expect(questionConnectors(question({ ...base, status: "approved", consistency: "conflict" }))[0]?.status).toBe("done");
    expect(questionConnectors(question({ ...base, consistency: "conflict" }))[0]?.status).toBe("conflict");
    expect(questionConnectors(question({ ...base, consistency: "vision_only" }))[0]?.status).toBe("pending");
    expect(questionConnectors(question(base))[0]?.dashed).toBe(false);
    expect(
      questionConnectors(
        question({ ...base, regions: [region(1, { x: 0, y: 0, width: 10, height: 10 }, "auto_vision")] }),
      )[0]?.dashed,
    ).toBe(true);
    expect(
      questionConnectors(
        question({ ...base, answerRegions: [answer(1, { x: 0, y: 20, width: 10, height: 10 }, "auto_vision")] }),
      )[0]?.dashed,
    ).toBe(true);
  });
});

describe("括号形连线的边界（10e 验收：答案区紧贴题框时中点连线只有 0.2% 高，看不出来）", () => {
  it("答案区紧贴在题框下面：连线仍然有一整段竖轨，从题框中部一直到答案区中部", () => {
    const [segment] = questionConnectors(
      question({
        regions: [region(1, { x: 15, y: 20, width: 70, height: 16 })],
        answerRegions: [answer(1, { x: 15, y: 36, width: 70, height: 8 })],
      }),
    );
    const ys = segment!.points.map(([, y]) => y);
    expect(Math.max(...ys) - Math.min(...ys)).toBe(12); // 28 → 40
  });

  it("框贴着页面左边缘：竖轨钳在 RAIL_MIN，「↓ 第 N 页」标记不贴边", () => {
    const [down] = questionConnectors(
      question({
        regions: [region(1, { x: 0, y: 80, width: 90, height: 10 })],
        answerRegions: [answer(2, { x: 0, y: 5, width: 90, height: 10 })],
      }),
    );
    expect(down!.points[1]![0]).toBe(RAIL_MIN);
    expect(down!.markerX).toBe(5);
  });
});

describe("connectorsByPage", () => {
  it("按页分组，页内按题目顺序；key 按 (题, 页) 唯一", () => {
    const byPage = connectorsByPage([
      question({
        id: "q-1",
        regions: [region(1, { x: 0, y: 0, width: 10, height: 10 })],
        answerRegions: [answer(2, { x: 0, y: 5, width: 10, height: 10 })],
      }),
      question({
        id: "q-2",
        regions: [region(2, { x: 0, y: 30, width: 10, height: 10 })],
        answerRegions: [answer(2, { x: 0, y: 50, width: 10, height: 10 })],
      }),
    ]);
    expect(byPage.get(1)?.map((segment) => segment.key)).toEqual(["q-1:1"]);
    expect(byPage.get(2)?.map((segment) => segment.key)).toEqual(["q-1:2", "q-2:2"]);
  });
});
