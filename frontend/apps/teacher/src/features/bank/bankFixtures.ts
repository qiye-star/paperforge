/** `SelectionBasket`/`SelectionBar` 测试共用的契约夹具（字段齐全，类型直接来自生成的 OpenAPI）。 */
import type { BankQuestionOut, QuestionFolderOut } from "./SelectionBar";

export function makeQuestion(over: Partial<BankQuestionOut> = {}): BankQuestionOut {
  return {
    id: "q-1",
    analysis: "解析",
    answer: "A",
    answerStatus: "present",
    assets: [],
    bbox: null,
    confidence: 0.9,
    document: {
      documentId: "doc-1",
      documentName: "2021答案.pdf",
      examType: null,
      grade: null,
      origin: "original",
      region: null,
      school: null,
      sourceRemoved: false,
      subject: null,
      textbook: null,
      year: null,
    },
    documentId: "doc-1",
    folderId: null,
    isVariation: false,
    material: null,
    merge: null,
    mergeOptOut: false,
    needsHumanReview: false,
    number: "1",
    options: null,
    pageNumber: 1,
    score: 5,
    sectionId: "sec-1",
    sources: [],
    status: "approved",
    stem: "题干",
    tags: [],
    type: "single",
    variation: null,
    variationBlockedReason: null,
    visibility: "private",
    ...over,
  };
}

export function makeFolder(over: Partial<QuestionFolderOut> = {}): QuestionFolderOut {
  return {
    id: "f-1",
    name: "文件夹",
    parentId: null,
    questionCount: 0,
    ...over,
  };
}
