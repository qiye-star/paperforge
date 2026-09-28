/**
 * 09c §7.10：原卷对照要框出这道题——取审核数据里这道题的 regions（part = question，可能跨页），与审核台同一套 0~100 百分比坐标。
 * 另有 `cardFromDetail`：URL 直接带 `edit=`（刷新）而这道题不在当前这一页时，用 `GET /questions/{id}` 的数据拼一张最小卡片。
 */
import type { BankQuestion, components, QuestionDetail } from "@jianti/api-client";
import { isGeneratedDocumentName } from "@jianti/domain";

type DocumentReviewOut = components["schemas"]["DocumentReviewOut"];
type QuestionReviewOut = components["schemas"]["QuestionReviewOut"];
type BBox = components["schemas"]["BBox"];

/** 编辑面板与原卷对照用到的卡片字段（`BankQuestion` 天然满足；刷新打开时由 `cardFromDetail` 拼出）。 */
export type EditCard = Pick<BankQuestion, "id" | "documentId" | "number" | "isVariation" | "sources"> & {
  document: Pick<BankQuestion["document"], "documentName" | "origin" | "sourceRemoved">;
};

export function findReviewQuestion(review: DocumentReviewOut, questionId: string): QuestionReviewOut | null {
  for (const section of review.sections) {
    const hit = section.questions.find((question) => question.id === questionId);
    if (hit) return hit;
  }
  return null;
}

export function questionBoxesByPage(question: QuestionReviewOut): Map<number, BBox[]> {
  const byPage = new Map<number, BBox[]>();
  for (const region of question.regions ?? []) {
    if (region.part !== "question") continue;
    const list = byPage.get(region.pageNumber) ?? [];
    list.push(region.bbox);
    byPage.set(region.pageNumber, list);
  }
  return byPage;
}

export function firstBoxPage(question: QuestionReviewOut): number | null {
  const pages = [...questionBoxesByPage(question).keys()];
  if (pages.length > 0) return Math.min(...pages);
  return question.pageNumber ?? null;
}

/**
 * 题目详情里没有文档的 `origin`，只能按这道题**自己所在文档**的名字判断：后端生成变式时文档名带「AI 变式 · 」前缀
 * （`isGeneratedDocumentName`）。自己的来源行在 `sources` 里（没合并的题 `sources = [自己]`；合并卡片里自己也在其中，
 * 但未必是 `sources[0]`）；万一找不到，退回主版本那一行的名字。
 */
export function cardFromDetail(detail: QuestionDetail): EditCard {
  const sources = detail.sources ?? [];
  const own = sources.find((source) => source.questionId === detail.id) ?? sources.find((source) => source.documentId === detail.documentId) ?? null;
  const documentName = own?.documentName ?? sources[0]?.documentName ?? "";
  const generated = isGeneratedDocumentName(documentName);
  return {
    id: detail.id,
    documentId: detail.documentId,
    number: detail.number,
    isVariation: generated,
    sources,
    document: {
      documentName,
      origin: generated ? "generated" : "original",
      sourceRemoved: own?.sourceRemoved ?? false,
    },
  };
}
