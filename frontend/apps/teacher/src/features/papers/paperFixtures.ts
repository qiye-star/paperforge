/**
 * 组卷与打印（docs/rebuild/12）测试共用的契约夹具：字段齐全，类型直接来自生成的 OpenAPI。
 * 只给 `*.test.ts[x]` 用（同 `features/bank/bankFixtures.ts`）。
 */
import type { components } from "@jianti/api-client";
import { newPaperSettings, type PaperSettings } from "@jianti/domain";

type Schemas = components["schemas"];
export type PaperPrintData = Schemas["PaperPrintDataOut"];
export type PrintItem = Schemas["PrintItemOut"];
export type PrintAsset = Schemas["PrintAssetOut"];
export type PrintMaterial = Schemas["PrintMaterialOut"];
export type BankQuestion = Schemas["BankQuestionOut"];
export type BankQuestionAsset = Schemas["BankQuestionAssetOut"];
export type BankMaterial = Schemas["BankMaterialOut"];

/** 课堂测试预设（板块 `objective` 客观题 / `subjective` 解答题），学科数学、初中。 */
export function makeSettings(over: Partial<PaperSettings> = {}): PaperSettings {
  return { ...newPaperSettings("数学", "middle", "classroom_quiz"), ...over };
}

export function makePrintAsset(over: Partial<PrintAsset> = {}): PrintAsset {
  return {
    id: "a-1",
    role: "question",
    optionKey: null,
    label: "",
    url: "https://files.example/a-1.png",
    width: 400,
    height: 300,
    ...over,
  };
}

export function makePrintItem(over: Partial<PrintItem> = {}): PrintItem {
  return {
    questionId: "q-1",
    sectionId: "objective",
    score: 5,
    type: "single",
    stem: "题干",
    options: [],
    answer: null,
    analysis: null,
    answerStatus: "present",
    materialId: null,
    assets: [],
    ...over,
  };
}

export function makePrintMaterial(over: Partial<PrintMaterial> = {}): PrintMaterial {
  return { id: "m-1", content: "材料正文", assets: [], ...over };
}

export function makePrintData(over: Partial<PaperPrintData> = {}): PaperPrintData {
  return {
    id: "p-1",
    variant: "student",
    title: "初中数学练习卷",
    subtitle: "建议用时 90 分钟",
    settings: makeSettings(),
    items: [],
    materials: [],
    ...over,
  };
}

export function makeBankAsset(over: Partial<BankQuestionAsset> = {}): BankQuestionAsset {
  return {
    id: "ba-1",
    kind: "figure",
    role: "question",
    optionKey: null,
    label: "",
    imageUrl: "https://files.example/ba-1.png",
    width: 400,
    height: 300,
    ...over,
  };
}

export function makeBankMaterial(over: Partial<BankMaterial> = {}): BankMaterial {
  return { id: "m-1", content: "材料正文", assets: [], memberQuestionIds: [], ...over };
}

export function makeBankQuestion(over: Partial<BankQuestion> = {}): BankQuestion {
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
      documentName: "2021 期中卷.pdf",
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
