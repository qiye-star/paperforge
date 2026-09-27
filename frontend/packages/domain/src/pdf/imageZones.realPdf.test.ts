/// <reference types="node" />
/**
 * 10e §一 图片分区在真卷上的黄金测试——与 `questionSpans.realPdf.test.ts` 同一条流水线（`getTextContent()` →
 * `reconstructReadingOrderDetailed` → `assembleTextLayerPages`，`getOperatorList()` → `extractImages`，再交给
 * `parseTextLayerDocument`），只取文字层与图片坐标、不渲染页面，每份 PDF 只加载一次。
 *
 * 断言三类东西：
 * - 规格验收列出的定点事实：2021答案 第 12~14 页三张短文图、2022答案 第 20 页漫画进空档并推荐下一题，
 *   2020答案 第 15 题题号行上的音符小图仍归第 15 题；
 * - 答案区里的图标成答案图（`zones = "answer"`）；
 * - 十份卷的空档图数量（`16` §4.1 回归基准的「待绑定图片数」）：答案卷按「答案区之后一律不绑」，试卷只有
 *   下一题题干带引用提示词的才进空档。数量变了先看是分区规则变了还是切题 / 切节变了，别直接改数。
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
// Node 端测试专用：pdfjs-dist 的 legacy 构建（与 extractImages.test.ts 同一做法）。
import { getDocument } from "pdfjs-dist/legacy/build/pdf.mjs";
import { describe, expect, it } from "vitest";
import { extractImages, type ExtractedImage, type OperatorList } from "./extractImages";
import { reconstructReadingOrderDetailed, type ReadingOrderPage, type TextItemLike } from "./readingOrder";
import { assembleTextLayerPages, parseTextLayerDocument, type TextLayerDocument } from "./textLayerDocument";

type ParsedPdf = TextLayerDocument<ExtractedImage>;

const parsedPdfCache = new Map<string, Promise<ParsedPdf>>();

function parseRealPdf(fileName: string): Promise<ParsedPdf> {
  let pending = parsedPdfCache.get(fileName);
  if (!pending) {
    pending = loadAndParse(fileName);
    parsedPdfCache.set(fileName, pending);
  }
  return pending;
}

const NO_OBJS = { get: () => undefined };

async function loadAndParse(fileName: string): Promise<ParsedPdf> {
  const path = fileURLToPath(new URL(`../../../../../docs/pdf_test/${fileName}`, import.meta.url));
  const loadingTask = getDocument({ data: new Uint8Array(readFileSync(path)) });
  const pdf = await loadingTask.promise;
  const pages: ReadingOrderPage[] = [];
  const images: ExtractedImage[] = [];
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
    const rawOps = await page.getOperatorList();
    const ops: OperatorList = { fnArray: rawOps.fnArray, argsArray: rawOps.argsArray };
    images.push(...extractImages(ops, NO_OBJS, pageNumber, pageWidth, pageHeight));
    pages.push({ pageNumber, text, lines });
  }
  await loadingTask.destroy();
  const { fullText, pageBreaks, lineSpans } = assembleTextLayerPages(pages);
  return parseTextLayerDocument({ fullText, pageBreaks, lineSpans, images });
}

const ANSWER_PAPERS = ["2020答案.pdf", "2021答案.pdf", "2022答案.pdf", "2023答案.pdf", "2024答案.pdf"];
const QUESTION_PAPERS = ["2020试卷.pdf", "2021试卷.pdf", "2022试卷.pdf", "2023试卷.pdf", "2024试卷.pdf"];

/** 第 2 个题目节的节名（五份卷都是「第2节（结构推断）」，语文部分）。 */
function secondSection(parsed: ParsedPdf): string {
  return parsed.sections.filter((s) => s.isQuestionSection)[1]?.label ?? "";
}

function findQuestion(parsed: ParsedPdf, sectionLabel: string, number: string) {
  return parsed.questions.find((q) => q.question.sectionLabel === sectionLabel && q.question.number === number);
}

const centerOf = (image: ExtractedImage) => image.box.y + image.box.height / 2;

describe("规格验收的定点事实", () => {
  it("2021答案：第 12、13、14 页三张短文图（宽 ≈ 69%）进空档，下方分别是第 2 节第 11/14/19 题，均推荐下一题", async () => {
    const parsed = await parseRealPdf("2021答案.pdf");
    const section2 = secondSection(parsed);
    expect(
      parsed.looseImages.map((l) => [l.image.pageNumber, l.before?.number, l.after?.number, l.suggested, l.reason]),
    ).toEqual([
      [12, "10", "11", "after", "after_answer"],
      [13, "13", "14", "after", "after_answer"],
      [14, "18", "19", "after", "after_answer"],
    ]);
    for (const loose of parsed.looseImages) {
      expect(loose.after?.sectionLabel).toBe(section2);
      expect(loose.image.box.width).toBeGreaterThan(67);
      expect(loose.image.box.width).toBeLessThan(71);
    }
    // 第 12 页那张在第 10 题解析最后一行「选D」之后、第 11 题题号之前。
    expect(parsed.looseImages[0]?.image.box.y).toBeCloseTo(46.4, 0);
    // 第 10 题不再有这张图，框也不再盖住它。
    const q10 = findQuestion(parsed, section2, "10");
    expect(q10?.images.filter((image) => image.pageNumber === 12)).toEqual([]);
    const passage = parsed.looseImages[0]?.image;
    const covering = (q10?.question.spans ?? []).filter(
      (s) => passage && s.pageNumber === 12 && s.bbox.y < centerOf(passage) && centerOf(passage) < s.bbox.y + s.bbox.height,
    );
    expect(covering).toEqual([]);
  });

  it("2022答案：第 20 页漫画（宽 ≈ 34%，页顶）进空档，推荐下一题「下列说法与漫画《过沟》…」（第 2 节第 17 题）", async () => {
    const parsed = await parseRealPdf("2022答案.pdf");
    const comic = parsed.looseImages.find((l) => l.image.pageNumber === 20);
    expect(comic?.image.box.y).toBeCloseTo(3.4, 0);
    expect(comic?.image.box.width).toBeCloseTo(33.7, 0);
    expect(comic?.after).toEqual({ sectionLabel: secondSection(parsed), number: "17" });
    expect(comic?.suggested).toBe("after");
    expect(findQuestion(parsed, secondSection(parsed), "17")?.question.stem.startsWith("下列说法与漫画《过沟》")).toBe(true);
  });

  it("2020答案：第 15 题题号行上的音符小图（y ≈ 43.2~45.7、宽 2~3%）仍归第 15 题（inline），不进空档、不归第 14 题", async () => {
    const parsed = await parseRealPdf("2020答案.pdf");
    const english = parsed.sections.find((s) => s.isQuestionSection)?.label ?? "";
    const q15 = findQuestion(parsed, english, "15");
    const onAnchor = (q15?.images ?? [])
      .map((image, k) => ({ image, zone: q15?.zones[k] }))
      .filter(({ image }) => image.pageNumber === 5 && image.box.y >= 43 && image.box.y + image.box.height <= 46);
    expect(onAnchor).toHaveLength(6);
    expect(onAnchor.every(({ image, zone }) => zone === "inline" && image.box.width < 4)).toBe(true);
    // 下一行「= ___,= ___,= ___?」里的 5 个音符同样归第 15 题（题面区）。
    expect(q15?.images.filter((image) => image.pageNumber === 5 && image.box.width < 4)).toHaveLength(11);
    expect(findQuestion(parsed, english, "14")?.images.filter((image) => image.pageNumber === 5)).toEqual([]);
    expect(parsed.looseImages.filter((l) => l.image.pageNumber === 5 && l.image.box.y > 40)).toEqual([]);
  });
});

describe("答案区里的图 → 答案图（zones = answer，上送 roleHint = answer）", () => {
  it("2022答案 数学部分第 13 题（第 27 页解析行里的小图）、2023答案 数学部分第 8 题（第 21 页解析）", async () => {
    const answerImages = async (fileName: string) => {
      const parsed = await parseRealPdf(fileName);
      return parsed.questions.flatMap((q) =>
        q.images
          .filter((_, k) => q.zones[k] === "answer")
          .map((image) => [q.question.sectionLabel, q.question.number, image.pageNumber]),
      );
    };
    expect(await answerImages("2022答案.pdf")).toEqual([["数学部分", "13", 27]]);
    expect(await answerImages("2023答案.pdf")).toEqual([["数学部分", "8", 21]]);
  });

  it("试卷没有答案区，一张答案图都没有", async () => {
    for (const fileName of QUESTION_PAPERS) {
      const parsed = await parseRealPdf(fileName);
      expect(parsed.questions.flatMap((q) => q.zones.filter((zone) => zone === "answer"))).toEqual([]);
    }
  });
});

describe("十份卷的空档图（16 §4.1「待绑定图片数」）", () => {
  it("答案卷：2020 1、2021 3、2022 3、2023 1、2024 3；除 2024 第 23 页一道没有答案区的题外都是 after_answer", async () => {
    const summary: [string, number, number, string][] = [];
    for (const fileName of ANSWER_PAPERS) {
      const parsed = await parseRealPdf(fileName);
      for (const loose of parsed.looseImages) {
        summary.push([fileName.slice(0, 4), loose.image.pageNumber, Math.round(loose.image.box.y), loose.reason]);
      }
    }
    expect(summary).toEqual([
      ["2020", 5, 12, "after_answer"], // 第 13 题答案区在上一页结束，第 14 题之前的小图
      ["2021", 12, 46, "after_answer"],
      ["2021", 13, 25, "after_answer"],
      ["2021", 14, 51, "after_answer"],
      ["2022", 20, 3, "after_answer"], // 漫画《过沟》
      ["2022", 25, 17, "after_answer"],
      ["2022", 28, 77, "after_answer"],
      ["2023", 1, 42, "after_answer"], // 第 1 题解析之后的版面广告
      ["2024", 16, 36, "after_answer"],
      ["2024", 23, 56, "after_answer"],
      // 「3.上建搭的积木…」被切成一道没有答案区的题，下一题「如图，…」带提示词。
      ["2024", 23, 64, "cued_next_stem"],
    ]);
  });

  it("试卷：只有下一题题干带引用提示词的 8 张进空档（cued_next_stem，全部推荐下一题），其余照旧归上一题", async () => {
    const summary: [string, number, string | undefined, string | undefined][] = [];
    for (const fileName of QUESTION_PAPERS) {
      const parsed = await parseRealPdf(fileName);
      for (const loose of parsed.looseImages) {
        expect(loose.reason).toBe("cued_next_stem");
        expect(loose.suggested).toBe("after");
        summary.push([fileName.slice(0, 4), loose.image.pageNumber, loose.after?.number, loose.before?.number]);
      }
    }
    expect(summary).toEqual([
      ["2020", 2, "11", "10"], // Which month can you see in the following picture?
      ["2021", 3, "16", "15"], // Which picture shows the poem…
      ["2021", 7, "11", "10"], // 以下说法正确的是
      ["2021", 7, "14", "13"], // 文段的主要内容…
      ["2021", 8, "19", "18"], // 文字横线处…
      ["2022", 13, "17", "16"], // 下列说法与漫画《过沟》…
      ["2023", 10, "20", "19"], // 以下图片…（「下图」）
      ["2024", 9, "15", "14"], // Where can you often see this picture?
    ]);
  });

  it("空档图不在任何题目 / 材料的图里，也不在任何题面框里（框只并本题的图，同页延伸收回到空档图之前）", async () => {
    for (const fileName of [...ANSWER_PAPERS, ...QUESTION_PAPERS]) {
      const parsed = await parseRealPdf(fileName);
      const owned = new Set(parsed.questions.flatMap((q) => q.images));
      const offenders: string[] = [];
      for (const { image } of parsed.looseImages) {
        if (owned.has(image)) offenders.push(`${fileName} p${image.pageNumber} owned`);
        const cy = centerOf(image);
        for (const { question } of parsed.questions) {
          for (const span of question.spans) {
            if (span.part === "question" && span.pageNumber === image.pageNumber && span.bbox.y < cy && cy < span.bbox.y + span.bbox.height) {
              offenders.push(`${fileName} p${image.pageNumber} in ${question.sectionLabel}#${question.number}`);
            }
          }
        }
      }
      expect(offenders).toEqual([]);
    }
  });
});
