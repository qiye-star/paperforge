/// <reference types="node" />
/**
 * 真卷分值黄金测试：路径 A 对 5 份答案卷抽出的分值，与 `docs/pdf_test/gold/*.json` 逐题比对。
 *
 * 起因（10e 验收）：2021答案 数学第 19 题吞了第 20 题，`splitBlockSections` 让题块里**最后一处**「分值N分」
 * 覆盖了前面的，第 19 题拿到了被吞那道题的 5 分（原卷 4 分）。视觉核实有时纠正、有时不纠正，回归基准的
 * 分值列就跟着模型抖。路径 A 自己把分值取对，才不靠运气。
 *
 * 加载流程与 `questionSpans.realPdf.test.ts` 相同（pdfjs-dist legacy 构建、同一条 `parseTextLayerDocument`
 * 流水线）；这里只要文字层，不需要图片。
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { getDocument } from "pdfjs-dist/legacy/build/pdf.mjs";
import { describe, expect, it } from "vitest";
import { reconstructReadingOrderDetailed, type ReadingOrderPage, type TextItemLike } from "./readingOrder";
import { assembleTextLayerPages, parseTextLayerDocument } from "./textLayerDocument";

interface GoldQuestion {
  section: number;
  number: string;
  score: number | null;
}

function repoPath(relative: string): string {
  return fileURLToPath(new URL(`../../../../../${relative}`, import.meta.url));
}

async function pathAScores(fileName: string): Promise<Map<string, number | null>> {
  const pdf = await getDocument({ data: new Uint8Array(readFileSync(repoPath(`docs/pdf_test/${fileName}`))) }).promise;
  const pages: ReadingOrderPage[] = [];
  for (let pageNumber = 1; pageNumber <= pdf.numPages; pageNumber++) {
    const page = await pdf.getPage(pageNumber);
    const [, , pageWidth = 0, pageHeight = 0] = page.view;
    const textContent = await page.getTextContent();
    const items: TextItemLike[] = textContent.items
      .filter((item): item is typeof item & { str: string; transform: number[] } => "str" in item)
      .map((item) => ({
        str: item.str,
        transform: item.transform as TextItemLike["transform"],
        width: "width" in item ? (item.width as number) : 0,
        height: "height" in item ? (item.height as number) : 0,
      }));
    const { text, lines } = reconstructReadingOrderDetailed(items, { pageWidth, pageHeight });
    pages.push({ pageNumber, text, lines });
  }
  const { fullText, pageBreaks, lineSpans } = assembleTextLayerPages(pages);
  const { sections, questions } = parseTextLayerDocument({ fullText, pageBreaks, lineSpans, images: [] });
  const ordinalByLabel = new Map(sections.map((section) => [section.label, section.ordinal]));
  return new Map(
    questions.map(({ question }) => [`${ordinalByLabel.get(question.sectionLabel)}-${question.number}`, question.score]),
  );
}

// 2024答案 原卷没有分值，不在这里。
const PAPERS = ["2020答案", "2021答案", "2022答案", "2023答案"] as const;

describe("路径 A 分值 = 黄金集（10e 验收发现的吞题串分）", () => {
  for (const paper of PAPERS) {
    it(`${paper}：黄金集里有分值的题，路径 A 抽出的分值逐题一致`, async () => {
      const gold = JSON.parse(readFileSync(repoPath(`docs/pdf_test/gold/${paper}.json`), "utf-8")) as {
        questions: GoldQuestion[];
      };
      const scores = await pathAScores(`${paper}.pdf`);
      const mismatches = gold.questions
        .filter((q) => q.score !== null && scores.has(`${q.section}-${q.number}`))
        .filter((q) => scores.get(`${q.section}-${q.number}`) !== q.score)
        .map((q) => `${q.section}-${q.number}: 黄金 ${q.score}，路径 A ${scores.get(`${q.section}-${q.number}`)}`);
      expect(mismatches).toEqual([]);
    }, 60_000);
  }

  it("2021答案 数学第 19 题（吞了第 20 题）取自己的 4 分，不取被吞那道题的 5 分", async () => {
    const scores = await pathAScores("2021答案.pdf");
    expect(scores.get("3-19")).toBe(4);
  }, 60_000);
});
