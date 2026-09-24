/**
 * 路径 A 基准测试驱动脚本——docs/rebuild/08b §5 / 16 的真实基准测试用。不是教师端
 * 上传流程的一部分（那是 docs/rebuild/10 的职责，跑在真实浏览器里），这里用
 * `pdfjs-dist` 的 legacy Node 构建在纯 Node 环境里跑同一套 `pdf/` 纯函数，产出与
 * 教师端上传后应该写入 `documents.text_parse_result`/`pages.text_layer`/
 * `pages.image_hypotheses` 完全同形状的 JSON，供 `backend/scripts/bench_08b.py`
 * 直接写库使用。
 *
 * 用法：
 *   node --experimental-strip-types scripts/run-path-a.ts <pdf路径> <输出目录>
 *
 * 只依赖 `page.getTextContent()`/`page.getOperatorList()`——不需要 canvas、不需要真的
 * 渲染页面：图片的精确坐标只来自 operator list 本身（`extractImages.ts` 的黄金测试已经
 * 验证过这一点），native_width/native_height 留空——这次基准测试只关心交叉校验的
 * agreement 分布，不关心图片裁剪后的真实像素（`page_bytes` 走的是视觉路径已经在下的
 * 页面 JPEG，不依赖路径 A 的位图）。
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { getDocument, OPS } from "pdfjs-dist/legacy/build/pdf.mjs";
import { extractImages, type OperatorList, type PercentBox } from "../src/pdf/extractImages.ts";
import { groupOptions, type OptionCandidate } from "../src/pdf/groupOptions.ts";
import { parseQuestions, type PageBreak } from "../src/pdf/parseQuestions.ts";
import { parseSections } from "../src/pdf/parseSections.ts";
import { reconstructReadingOrder, type TextItemLike } from "../src/pdf/readingOrder.ts";

interface PageArtifact {
  pageNumber: number;
  text: string;
  imageHints: string[];
}

function toOperatorList(raw: { fnArray: number[]; argsArray: unknown[][] }): OperatorList {
  return { fnArray: raw.fnArray, argsArray: raw.argsArray };
}

function describeGroup(pageNumber: number, images: readonly { imageId: string }[]): string {
  const keys = images.map((_, index) => "ABCDEFGH"[index] ?? String(index));
  return `第 ${pageNumber} 页：${images.length} 张图片可能是同一组选项 ${keys[0]}-${keys.at(-1)}`;
}

async function main(): Promise<void> {
  const pdfPath = process.argv[2];
  const outDir = process.argv[3];
  if (!pdfPath || !outDir) {
    console.error("用法：node --experimental-strip-types run-path-a.ts <pdf路径> <输出目录>");
    process.exit(1);
  }

  const data = new Uint8Array(readFileSync(pdfPath));
  const pdf = await getDocument({ data }).promise;

  const pages: PageArtifact[] = [];
  const pageBreaks: PageBreak[] = [];
  const fullTextParts: string[] = [];
  let cursor = 0;
  const noObjs = { get: () => undefined };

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
    const pageText = reconstructReadingOrder(items, { pageWidth, pageHeight });

    const rawOps = await page.getOperatorList();
    const images = extractImages(toOperatorList(rawOps), noObjs, pageNumber, pageWidth, pageHeight);
    const candidates: OptionCandidate[] = images.map((img) => ({
      imageId: img.imageId,
      pageNumber: img.pageNumber,
      box: img.box,
    }));
    const groups = groupOptions(candidates);
    const imageHints = groups.map((g) => describeGroup(pageNumber, g.images));

    pages.push({ pageNumber, text: pageText, imageHints });
    pageBreaks.push({ pageNumber, startOffset: cursor });
    fullTextParts.push(pageText);
    cursor += pageText.length + 1; // 与 fullTextParts.join("\n") 的实际拼接方式对齐
  }

  const fullText = fullTextParts.join("\n");
  const sections = parseSections(fullText);
  const questions = parseQuestions(fullText, sections, pageBreaks).map((q) => ({
    sectionLabel: q.sectionLabel,
    number: q.number,
    type: q.type,
    stem: q.stem,
    options: q.options.map((o) => ({ key: o.key, content: o.content })),
    answer: q.answer,
    analysis: q.analysis,
    score: q.score,
    pageNumber: q.pageNumber,
    sourcePages: [q.pageNumber],
    images: [] as PercentBox[], // 已知限制：本次基准测试不做图片→题目的归属推断，见脚本头部说明。
    tags: [] as string[],
    confidence: 1.0,
    answerSource: q.answerSource,
  }));

  const textParseResult = {
    source: "text",
    sections: sections.map((s) => ({
      ordinal: s.ordinal,
      label: s.label,
      subject: s.subject,
      isQuestionSection: s.isQuestionSection,
    })),
    questions,
  };

  mkdirSync(outDir, { recursive: true });
  const stem = basename(pdfPath).replace(/\.pdf$/i, "");
  writeFileSync(join(outDir, `${stem}.text_parse_result.json`), JSON.stringify(textParseResult, null, 2));
  writeFileSync(
    join(outDir, `${stem}.pages.json`),
    JSON.stringify(
      pages.map((p) => ({
        pageNumber: p.pageNumber,
        textLayer: { text: p.text },
        imageHypotheses: { hints: p.imageHints },
      })),
      null,
      2,
    ),
  );

  console.log(
    `${stem}: ${pdf.numPages} 页，解析出 ${questions.length} 道题，` +
      `${sections.length} 个节，${pages.reduce((n, p) => n + p.imageHints.length, 0)} 组图片候选`,
  );
  console.log(`OPS 常量健全性检查（应为数字）：save=${OPS.save}`);
}

await main();
