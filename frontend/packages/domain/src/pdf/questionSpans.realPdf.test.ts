/// <reference types="node" />
/**
 * 10d 路径 A 在真卷上的黄金测试——与 `scripts/run-path-a.ts`、教师端上传同一条流水线
 * （`getTextContent()` → `reconstructReadingOrderDetailed` → `lineSpansForPage`，`getOperatorList()` →
 * `extractImages`，再交给 `parseTextLayerDocument`）。只取文字层与图片坐标、不渲染页面，每份 PDF 只加载一次。
 *
 * 断言两类东西：
 * - 不依赖人工逐题标注的结构性质：每题至少一个题面框、框在页面内、每个 (页, 段) 至多一条、相邻两题的框
 *   基本不重叠、题面区的已归属图片都在本题题面框里；
 * - 实测过的定点事实：2023答案 第 1 题的位置、2021 两份卷里写重的题号与被拒的题号（诊断）、2022/2023答案
 *   的材料（来源 + 成员）、解析里不再有材料正文、断词造成的假选项。
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
// Node 端测试专用：pdfjs-dist 的 legacy 构建（与 extractImages.test.ts 同一做法）。
import { getDocument } from "pdfjs-dist/legacy/build/pdf.mjs";
import { beforeAll, describe, expect, it } from "vitest";
import { extractImages, type ExtractedImage, type OperatorList } from "./extractImages";
import {
  type ParseDiagnostic,
  type ParsedMaterial,
  type ParsedQuestion,
  type QuestionPartSpan,
} from "./parseQuestions";
import type { ParsedSection } from "./parseSections";
import { reconstructReadingOrderDetailed, type ReadingOrderPage, type TextItemLike } from "./readingOrder";
import { assembleTextLayerPages, parseTextLayerDocument } from "./textLayerDocument";

interface ParsedPdf {
  sections: ParsedSection[];
  questions: ParsedQuestion[];
  /** 与 `questions` 一一对应：归属给每道题的图片。 */
  images: ExtractedImage[][];
  materials: ParsedMaterial[];
  diagnostics: ParseDiagnostic[];
  /** 整卷层面被当成页眉页脚剔掉的行。 */
  removedFurniture: { pageNumber: number; text: string }[];
}

/** 每份 PDF 只加载、解析一次——多个 describe 共用同一个结果。 */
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
  const allImages: ExtractedImage[] = [];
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
    allImages.push(...extractImages(ops, NO_OBJS, pageNumber, pageWidth, pageHeight));
    pages.push({ pageNumber, text, lines });
  }
  await loadingTask.destroy();
  const { fullText, pageBreaks, lineSpans, removedFurniture } = assembleTextLayerPages(pages);
  const document = parseTextLayerDocument({ fullText, pageBreaks, lineSpans, images: allImages });
  return {
    sections: document.sections,
    questions: document.questions.map((entry) => entry.question),
    images: document.questions.map((entry) => entry.images),
    materials: document.materials,
    diagnostics: document.diagnostics,
    removedFurniture,
  };
}

/** 两个框在 y 方向的重叠高度（x 方向不相交时记 0）。 */
function verticalOverlap(a: QuestionPartSpan, b: QuestionPartSpan): number {
  if (a.pageNumber !== b.pageNumber) return 0;
  const xOverlap = Math.min(a.bbox.x + a.bbox.width, b.bbox.x + b.bbox.width) - Math.max(a.bbox.x, b.bbox.x);
  if (xOverlap <= 0) return 0;
  return Math.max(0, Math.min(a.bbox.y + a.bbox.height, b.bbox.y + b.bbox.height) - Math.max(a.bbox.y, b.bbox.y));
}

/** 相邻两题（以及同一题的题面 / 答案区）之间允许的重叠：四周留白（上下各 0.6）在行距很紧时会互相
 * 咬进去一点，但不能超过 1%。 */
const OVERLAP_TOLERANCE = 1;
const EPSILON = 1e-9;
/** 图片比下一个块的行顶还低一点点时，题面框只能停在下一个块之前——允许图片露出这么多。 */
const IMAGE_TOLERANCE = 0.2;

function expectInPage(spans: readonly QuestionPartSpan[]): void {
  const keys = spans.map((s) => `${s.pageNumber}:${s.part}`);
  expect(new Set(keys).size).toBe(keys.length);
  for (const { bbox } of spans) {
    expect(bbox.x).toBeGreaterThanOrEqual(0);
    expect(bbox.y).toBeGreaterThanOrEqual(0);
    expect(bbox.width).toBeGreaterThan(0);
    expect(bbox.height).toBeGreaterThan(0);
    expect(bbox.x + bbox.width).toBeLessThanOrEqual(100 + EPSILON);
    expect(bbox.y + bbox.height).toBeLessThanOrEqual(100 + EPSILON);
  }
}

describe.each(["2022答案.pdf", "2023答案.pdf"])("%s 的题目框（结构性质）", (fileName) => {
  let parsed: ParsedPdf;
  beforeAll(async () => {
    parsed = await parseRealPdf(fileName);
  });

  it("解析出题目，且每道题至少有一个题面（question）框", () => {
    expect(parsed.questions.length).toBeGreaterThan(50);
    const missing = parsed.questions.filter((q) => !q.spans.some((s) => s.part === "question"));
    expect(missing.map((q) => `${q.sectionLabel}#${q.number}`)).toEqual([]);
  });

  it("题目与材料的每个框都在 0~100 之内且面积非零；每个 (页, 段) 至多一条", () => {
    for (const question of parsed.questions) expectInPage(question.spans);
    for (const material of parsed.materials) expectInPage(material.spans);
  });

  it("相邻两题在同一页上的框重叠不超过 1%", () => {
    const { questions } = parsed;
    const offenders: string[] = [];
    for (let i = 1; i < questions.length; i++) {
      const prev = questions[i - 1];
      const cur = questions[i];
      if (!prev || !cur) continue;
      for (const a of prev.spans) {
        for (const b of cur.spans) {
          const overlap = verticalOverlap(a, b);
          if (overlap > OVERLAP_TOLERANCE) offenders.push(`${prev.number}/${cur.number} p${a.pageNumber}: ${overlap}`);
        }
      }
    }
    expect(offenders).toEqual([]);
  });

  it("同一题同一页上，题面框在答案区框之上（重叠不超过 1%）", () => {
    for (const question of parsed.questions) {
      for (const answer of question.spans.filter((s) => s.part === "answer")) {
        const stem = question.spans.find((s) => s.part === "question" && s.pageNumber === answer.pageNumber);
        if (!stem) continue;
        expect(stem.bbox.y).toBeLessThan(answer.bbox.y);
        expect(verticalOverlap(stem, answer)).toBeLessThanOrEqual(OVERLAP_TOLERANCE);
      }
    }
  });

  it("题面区（答案区之前）的已归属图片全部落在本题的题面框里", () => {
    const outside: string[] = [];
    parsed.questions.forEach((question, index) => {
      const firstAnswer = question.spans.find((s) => s.part === "answer");
      for (const image of parsed.images[index] ?? []) {
        if (
          firstAnswer &&
          (image.pageNumber > firstAnswer.pageNumber ||
            (image.pageNumber === firstAnswer.pageNumber && image.box.y >= firstAnswer.bbox.y + 0.6))
        ) {
          continue;
        }
        const covered = question.spans.some(
          (s) =>
            s.part === "question" &&
            s.pageNumber === image.pageNumber &&
            image.box.y >= s.bbox.y - IMAGE_TOLERANCE &&
            image.box.y + image.box.height <= s.bbox.y + s.bbox.height + IMAGE_TOLERANCE,
        );
        if (!covered) outside.push(`${question.sectionLabel}#${question.number} p${image.pageNumber}`);
      }
    });
    expect(outside).toEqual([]);
  });

  it("没有解析诊断（两份卷都没有被锚点规则拒掉的题）", () => {
    expect(parsed.diagnostics).toEqual([]);
  });
});

describe("2023答案.pdf 的定点事实", () => {
  let parsed: ParsedPdf;
  beforeAll(async () => {
    parsed = await parseRealPdf("2023答案.pdf");
  });
  const find = (sectionLabel: string, number: string) =>
    parsed.questions.find((q) => q.sectionLabel === sectionLabel && q.number === number);

  it("第 1 节第 1 题的题面框在第 1 页、标题之下，并盖住题干下方的图片选项（四幅图是一张合成图）", () => {
    const firstSection = parsed.sections.find((s) => s.isQuestionSection);
    const index = parsed.questions.findIndex((q) => q.sectionLabel === firstSection?.label && q.number === "1");
    const q1 = parsed.questions[index];
    const stem = q1?.spans.find((s) => s.part === "question");
    expect(stem?.pageNumber).toBe(1);
    // 实测：大标题的基线在 y≈10%，第 1 题题干行顶约 16%（框 y = 行顶 - 0.6）。
    expect(stem?.bbox.y).toBeGreaterThan(10);
    expect(stem?.bbox.y).toBeLessThan(20);
    const answer = q1?.spans.find((s) => s.part === "answer");
    expect(answer?.pageNumber).toBe(1);
    expect(answer?.bbox.y).toBeGreaterThan(stem?.bbox.y ?? 0);
    // 归属给第 1 题的只有题干下方的选项合成图（y≈18~28）；解析之后的版面广告（y≈41.5）10e 起进空档
    // （`looseImages`，见 imageZones.realPdf.test.ts），不再挂在第 1 题上。
    const optionImages = (parsed.images[index] ?? []).filter((image) => image.box.y < (answer?.bbox.y ?? 0));
    expect(optionImages).toHaveLength(1);
    expect(parsed.images[index]).toHaveLength(1);
    const lowest = Math.max(...optionImages.map((image) => image.box.y + image.box.height));
    expect(lowest).toBeGreaterThan(25);
    expect((stem?.bbox.y ?? 0) + (stem?.bbox.height ?? 0)).toBeGreaterThanOrEqual(lowest);
  });

  it("材料：英语 5 则显式说明、第 2 节「王子猷」（节首）与《小王子》「意境」两则（两题之间）", () => {
    expect(parsed.materials.map((m) => [m.materialKey, m.origin, m.memberNumbers.join(",")])).toEqual([
      ["s1-m1", "instruction", "22"],
      ["s1-m2", "instruction", "23"],
      ["s1-m3", "instruction", "24"],
      ["s1-m4", "instruction", "25,26,27"],
      ["s1-m5", "instruction", "28,29,30"],
      ["s2-m1", "leading", "1,2,3"],
      ["s2-m2", "between", "6,7,8"],
      ["s2-m3", "between", "22,23"],
    ]);
    const [, , , , , wang, prince] = parsed.materials;
    expect(wang?.content.startsWith("王子猷居山阴")).toBe(true);
    expect(wang?.pageNumber).toBe(12);
    expect(prince?.content.startsWith("小王子对那里的玫瑰说")).toBe(true);
    expect(parsed.materials[0]?.content.startsWith("South Africa Ducks on patrol")).toBe(true);
  });

  it("解析里不再有材料正文（第 2 节第 5 题不再吞《小王子》，英语各题不再吞下一篇的说明与短文）", () => {
    const section2 = parsed.sections.filter((s) => s.isQuestionSection)[1]?.label ?? "";
    expect(find(section2, "5")?.analysis).toBe("结合生活实际可知，选A。");
    for (const material of parsed.materials) {
      const head = material.content.slice(0, 15);
      const polluted = parsed.questions.filter(
        (q) => q.analysis.includes("Read the following") || (head.length >= 10 && q.analysis.includes(head)),
      );
      expect(polluted.map((q) => `${q.sectionLabel}#${q.number}`)).toEqual([]);
    }
    // 第 3 题前的划线句太短、不成材料，挪进第 3 题题干开头，不再留在第 2 题解析里。
    expect(find(section2, "2")?.analysis).not.toContain("夜大雪眠觉开室命酌酒四望皎然");
    expect(find(section2, "3")?.stem.startsWith("夜大雪眠觉开室命酌酒四望皎然")).toBe(true);
  });

  it("断词造成的假选项：第 22 题（foo D.）、第 29 题（nee D. / har D.）都只有 A~D 四个选项", () => {
    const english = parsed.sections.find((s) => s.isQuestionSection)?.label ?? "";
    expect(find(english, "22")?.options.map((o) => [o.key, o.content])).toEqual([
      ["A", "②③"],
      ["B", "①④"],
      ["C", "①②"],
      ["D", "③④"],
    ]);
    expect(find(english, "29")?.options.map((o) => o.key)).toEqual(["A", "B", "C", "D"]);
  });
});

describe("2022答案.pdf 的材料", () => {
  it("「Question 11-15」「Question 16-20」两则显式说明（材料是图片，正文为空、框盖到下一题之前）与完形 25-28", async () => {
    const parsed = await parseRealPdf("2022答案.pdf");
    const english = parsed.materials.filter((m) => m.sectionLabel === parsed.sections[0]?.label);
    expect(english.map((m) => [m.origin, m.memberNumbers.join(","), m.content.length > 0])).toEqual([
      ["instruction", "11,12,13,14,15", false],
      ["instruction", "16,17,18,19,20", false],
      ["between", "25,26,27,28", true],
    ]);
    // 泰国节日表格（图片）在说明与第 11 题之间：材料框从说明行一直盖到第 11 题之前。
    const table = english[0]?.spans[0]?.bbox;
    expect((table?.y ?? 0) + (table?.height ?? 0)).toBeGreaterThan(55);
    // 第 10 题的答案不再带着下一篇的说明，第 24 题的解析不再带着完形短文。
    const q10 = parsed.questions.find((q) => q.sectionLabel === english[0]?.sectionLabel && q.number === "10");
    const q24 = parsed.questions.find((q) => q.sectionLabel === english[0]?.sectionLabel && q.number === "24");
    expect(q10?.answer).toBe("B. Mencius's mother moved three times.");
    expect(q24?.analysis).not.toContain("Read the following");
  });
});

describe("2021 两份卷：原卷写重的「1.1.下列小数中」与被当成小数的「20.4个男生」", () => {
  it("「1.1.」（两段数字相同）现在认作题号：数学部分从第 1 题开始，不再被上一节吞掉", async () => {
    const { questions, sections } = await parseRealPdf("2021答案.pdf");
    const math = sections.find((s) => s.label.includes("数学"))?.label;
    const q1 = questions.find((q) => q.sectionLabel === math && q.number === "1");
    expect(q1?.stem.startsWith("下列小数中")).toBe(true);
    expect(q1?.answer).toContain("C");
  });

  it("答案卷里「20.4个男生」把自己的「正确答案:」带进了上一题 → swallowed_question", async () => {
    const { diagnostics } = await parseRealPdf("2021答案.pdf");
    expect(diagnostics.map((d) => [d.kind, d.number, d.pageNumber, d.text])).toEqual([
      ["swallowed_question", "19", 20, "正确答案:"],
    ]);
  });

  it("试卷里没有答案区 → unrecognized_anchor，number 是行首形似的题号", async () => {
    const { diagnostics } = await parseRealPdf("2021试卷.pdf");
    expect(diagnostics.map((d) => [d.kind, d.number, d.pageNumber, d.text.slice(0, 8)])).toEqual([
      ["unrecognized_anchor", "20", 12, "20.4个男生t"],
    ]);
  });
});

describe("页眉页脚（10d）：边距里的正文不再被当成页眉页脚扔掉", () => {
  it("2021答案 第 7 页页首的「B.dog」留下了：第 21 题四个选项齐全（旧规则只剩 A/C/D）", async () => {
    const parsed = await parseRealPdf("2021答案.pdf");
    const english = parsed.sections.find((s) => s.isQuestionSection)?.label;
    const q21 = parsed.questions.find((q) => q.sectionLabel === english && q.number === "21");
    expect(q21?.options.map((o) => [o.key, o.content])).toEqual([
      ["A", "cat"],
      ["B", "dog"],
      ["C", "mouse"],
      ["D", "rabbit"],
    ]);
    expect(parsed.removedFurniture).toEqual([]);
  });

  it("2024答案 每页 91% 高度处的「N/27」页码整卷剔除，且不再混进任何题目", async () => {
    const parsed = await parseRealPdf("2024答案.pdf");
    expect(parsed.removedFurniture).toHaveLength(27);
    expect(parsed.removedFurniture.every((line) => /^\d+\/27$/.test(line.text))).toBe(true);
    const leaked = parsed.questions.filter((q) =>
      /(?<![\d/])\d{1,2}\/27(?!\d)/.test([q.stem, q.analysis, q.answer, ...q.options.map((o) => o.content)].join("|")),
    );
    expect(leaked.map((q) => `${q.sectionLabel}#${q.number}`)).toEqual([]);
  });
});

describe("2024答案.pdf 英语部分：答案写在解析开头", () => {
  it("33 道英语题里 31 道有答案（旧规则 3 道，其中 2 道还只抽到多选的一半）", async () => {
    const parsed = await parseRealPdf("2024答案.pdf");
    const english = parsed.questions.filter((q) => ["英语部分", "模拟题目", "正式题目"].includes(q.sectionLabel));
    expect(english).toHaveLength(33);
    expect(english.filter((q) => q.answer.length > 0)).toHaveLength(31);
    const answerOf = (section: string, number: string) =>
      english.find((q) => q.sectionLabel === section && q.number === number)?.answer;
    expect(answerOf("模拟题目", "1")).toBe("B");
    expect(answerOf("模拟题目", "2")).toBe("AD");
    expect(answerOf("正式题目", "2")).toBe("C");
    expect(answerOf("正式题目", "19")).toBe("AC");
    expect(answerOf("正式题目", "22")).toBe("CD");
    // 行首「答案：C 选项」（这一题后面接的是语文部分的写法）。
    expect(answerOf("正式题目", "29")).toBe("C 选项");
  });

  it("数学部分第 2 题「【答案】C【解析】根据效率比…」同一行：答案 C、解析不再带着【答案】", async () => {
    const parsed = await parseRealPdf("2024答案.pdf");
    const q2 = parsed.questions.find((q) => q.sectionLabel === "数学部分" && q.number === "2");
    expect(q2?.answer).toBe("C");
    expect(q2?.analysis.startsWith("根据效率比设份数")).toBe(true);
  });
});
