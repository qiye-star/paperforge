/** 变式对话框测试共用的契约夹具（字段齐全，类型直接来自生成的 OpenAPI）。只给 `*.test.ts[x]` 用。 */
import type { VariationRunOut, components } from "@jianti/api-client";

export type VariationCandidateOut = components["schemas"]["VariationCandidateOut"];

export function makeCandidate(ordinal: number, over: Partial<VariationCandidateOut> = {}): VariationCandidateOut {
  return {
    id: `cand-${ordinal}`,
    ordinal,
    status: "awaiting_teacher",
    diagramPreviewUrl: null,
    question: {
      type: "single",
      stem: `候选题干 ${ordinal}`,
      options: [
        { key: "A", content: "1" },
        { key: "B", content: "2" },
      ],
      answer: "A",
      analysis: `候选解析 ${ordinal}`,
      tags: [],
      changeNote: `改了数值 ${ordinal}`,
      diagram: null,
    },
    review: { mode: "multi_agent", status: "passed", score: 90, issues: [], reviewer: "审校模型" },
    ...over,
  };
}

export function makeRun(over: Partial<VariationRunOut> = {}): VariationRunOut {
  return {
    runId: "run-1",
    status: "awaiting_teacher",
    cached: false,
    qualityMode: "reviewed",
    diagramMode: "auto",
    difficulty: "similar",
    requestedCount: 2,
    sourceQuestionId: "q-1",
    error: null,
    errorCode: null,
    createdAt: "2026-09-27T08:00:00Z",
    updatedAt: "2026-09-27T08:01:00Z",
    completedAt: null,
    workflow: {
      generator: "命题模型",
      generatorProfileId: null,
      reviewer: "审校模型",
      reviewerProfileId: null,
      rejectedCandidateCount: 0,
      rejectedReasons: [],
      passed: 2,
      revised: 0,
      rulesPassed: 2,
      diagrams: 0,
      stageHistory: [],
      acceptedCandidateIds: [],
    },
    candidates: [makeCandidate(1), makeCandidate(2)],
    ...over,
  };
}

/** 生成中的运行（`candidates` 为空——服务端只在 awaiting_teacher / complete / cancelled 时给候选）。 */
export function makeRunningRun(status: VariationRunOut["status"], over: Partial<VariationRunOut> = {}): VariationRunOut {
  return makeRun({ status, candidates: [], ...over });
}
