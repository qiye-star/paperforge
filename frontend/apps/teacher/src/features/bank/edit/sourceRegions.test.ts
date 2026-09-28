import { describe, expect, it } from "vitest";

import type { components } from "@jianti/api-client";

import { cardFromDetail, findReviewQuestion, firstBoxPage, questionBoxesByPage, type EditCard } from "./sourceRegions";

type DocumentReviewOut = components["schemas"]["DocumentReviewOut"];
type QuestionReviewOut = components["schemas"]["QuestionReviewOut"];
type QuestionRegionOut = components["schemas"]["QuestionRegionOut"];

function region(pageNumber: number, part: "question" | "answer", y: number): QuestionRegionOut {
  return { id: `r-${pageNumber}-${part}-${y}`, pageId: null, pageNumber, part, position: 0, source: "manual", bbox: { x: 10, y, width: 80, height: 10 } } as QuestionRegionOut;
}

function reviewQuestion(id: string, regions: QuestionRegionOut[], pageNumber = 4): QuestionReviewOut {
  return { id, pageNumber, number: "5", regions } as unknown as QuestionReviewOut;
}

const target = reviewQuestion("q-2", [region(3, "question", 70), region(2, "question", 20), region(3, "answer", 5)]);
const review = {
  sections: [
    { id: "s1", questions: [reviewQuestion("q-1", [])] },
    { id: "s2", questions: [target] },
  ],
} as unknown as DocumentReviewOut;

describe("sourceRegions", () => {
  it("findReviewQuestion：跨节找到这道题；找不到返回 null", () => {
    expect(findReviewQuestion(review, "q-2")).toBe(target);
    expect(findReviewQuestion(review, "missing")).toBeNull();
  });

  it("questionBoxesByPage：只取 part = question，按页分组", () => {
    const byPage = questionBoxesByPage(target);
    expect([...byPage.keys()].sort()).toEqual([2, 3]);
    expect(byPage.get(3)).toEqual([{ x: 10, y: 70, width: 80, height: 10 }]);
    expect(byPage.get(2)).toEqual([{ x: 10, y: 20, width: 80, height: 10 }]);
  });

  it("firstBoxPage：有框时取最小页码，没有框时退回题目的 pageNumber", () => {
    expect(firstBoxPage(target)).toBe(2);
    expect(firstBoxPage(reviewQuestion("q-3", [region(1, "answer", 5)], 4))).toBe(4);
  });

  it("cardFromDetail：按自己所在文档的名字判断变式题（没合并的题 sources = [自己]；合并卡片里自己未必排第一）", () => {
    const own = (over: Record<string, unknown> = {}) => ({ documentId: "doc-9", documentName: "期中卷.pdf", hasAnswer: true, number: "3", questionId: "q-9", sectionLabel: "一", sourceRemoved: false, uploadedAt: "2026-09-20T08:00:00Z", ...over });
    const original = cardFromDetail({ id: "q-9", documentId: "doc-9", number: "3", sources: [own()] } as never);
    expect(original.isVariation).toBe(false);
    expect(original.document.origin).toBe("original");
    expect(original.document.documentName).toBe("期中卷.pdf");
    expect(original.sources).toHaveLength(1);

    const variation: EditCard = cardFromDetail({ id: "q-9", documentId: "doc-9", number: "3", sources: [own({ documentName: "AI 变式 · 期中卷.pdf" })] } as never);
    expect(variation.isVariation).toBe(true);
    expect(variation.document.origin).toBe("generated");

    const mainElsewhere = own({ questionId: "q-1", documentId: "doc-1", documentName: "2021答案.pdf" });
    const merged = cardFromDetail({ id: "q-9", documentId: "doc-9", number: "3", sources: [mainElsewhere, own({ sourceRemoved: true })] } as never);
    expect(merged.document.origin).toBe("original");
    expect(merged.document.documentName).toBe("期中卷.pdf");
    expect(merged.document.sourceRemoved).toBe(true);
  });
});
