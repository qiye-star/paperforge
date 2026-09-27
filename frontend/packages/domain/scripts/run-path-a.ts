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
 * 文字层/图片候选只依赖 `page.getTextContent()`/`page.getOperatorList()`——图片的精确
 * 坐标只来自 operator list 本身（`extractImages.ts` 的黄金测试已经验证过这一点）。
 *
 * 另外真的渲染每一页成 JPEG（`@napi-rs/canvas` 作为 pdfjs-dist legacy Node 构建的
 * canvasFactory，见 `CLAUDE.md` 里记录的用法）——视觉路径（路径 B）需要真实页面位图
 * 才能真的调用模型，不能像文字层那样只取几何坐标。缩放比例 1.65、JPEG quality 0.9，
 * 与旧系统 `components/UploadWorkbench.tsx::canvasToPage` 的既有约定对齐，保证基准
 * 测试喂给模型的图片质量与教师端实际上传的一致。
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import type { Canvas as NodeCanvas, SKRSContext2D } from "@napi-rs/canvas";
import { getDocument, OPS } from "pdfjs-dist/legacy/build/pdf.mjs";
import { extractImages, type ExtractedImage, type OperatorList } from "../src/pdf/extractImages.ts";
import { groupOptions, type OptionCandidate } from "../src/pdf/groupOptions.ts";
import {
  reconstructReadingOrderDetailed,
  type ReadingOrderPage,
  type TextItemLike,
} from "../src/pdf/readingOrder.ts";
import { roleHintOf } from "../src/pdf/imageZones.ts";
import { assembleTextLayerPages, parseTextLayerDocument } from "../src/pdf/textLayerDocument.ts";

interface PageArtifact {
  pageNumber: number;
  text: string;
  imageHints: string[];
  jpegWidth: number;
  jpegHeight: number;
}

/** 与旧系统 `UploadWorkbench.tsx::renderPdf` 完全一致的渲染约定——见本文件头部说明。 */
const RENDER_SCALE = 1.65;
const JPEG_QUALITY = 0.9;

interface NodeCanvasAndContext {
  canvas: NodeCanvas;
  context: SKRSContext2D;
}

/** pdfjs-dist 的 `PDFDocumentProxy.canvasFactory` 类型定义里只标了 `Object`——运行时
 * 在 Node 环境下就是内部的 `NodeCanvasFactory`（用 `@napi-rs/canvas` 建 canvas，见
 * 本文件顶部说明），这里补一个准确的类型断言，不用 `any`。 */
interface PdfCanvasFactory {
  create(width: number, height: number): NodeCanvasAndContext;
  destroy(canvasAndContext: NodeCanvasAndContext): void;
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

  mkdirSync(outDir, { recursive: true });
  const stem = basename(pdfPath).replace(/\.pdf$/i, "");

  const data = new Uint8Array(readFileSync(pdfPath));
  const pdf = await getDocument({ data }).promise;

  const pages: PageArtifact[] = [];
  const readingOrderPages: ReadingOrderPage[] = [];
  const allImages: ExtractedImage[] = [];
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
    const { text: pageText, lines } = reconstructReadingOrderDetailed(items, { pageWidth, pageHeight });

    const rawOps = await page.getOperatorList();
    const images = extractImages(toOperatorList(rawOps), noObjs, pageNumber, pageWidth, pageHeight);
    allImages.push(...images);
    const candidates: OptionCandidate[] = images.map((img) => ({
      imageId: img.imageId,
      pageNumber: img.pageNumber,
      box: img.box,
    }));
    const groups = groupOptions(candidates);
    const imageHints = groups.map((g) => describeGroup(pageNumber, g.images));

    const viewport = page.getViewport({ scale: RENDER_SCALE });
    const jpegWidth = Math.round(viewport.width);
    const jpegHeight = Math.round(viewport.height);
    const canvasFactory = pdf.canvasFactory as unknown as PdfCanvasFactory;
    const canvasAndContext = canvasFactory.create(jpegWidth, jpegHeight);
    // `@napi-rs/canvas` 的 `SKRSContext2D` 没有实现 DOM `CanvasRenderingContext2D` 里
    // pdf.js 渲染路径用不到的少数无障碍相关方法（如 drawFocusIfNeeded）——pdf.js
    // legacy Node 构建自己内部也是这样用的（见 NodeCanvasFactory 源码），运行时无影响。
    await page.render({
      canvasContext: canvasAndContext.context as unknown as CanvasRenderingContext2D,
      viewport,
    }).promise;
    const jpegBuffer: Buffer = canvasAndContext.canvas.toBuffer("image/jpeg", JPEG_QUALITY * 100);
    canvasFactory.destroy(canvasAndContext);
    writeFileSync(join(outDir, `${stem}.p${pageNumber}.jpg`), jpegBuffer);

    pages.push({ pageNumber, text: pageText, imageHints, jpegWidth, jpegHeight });
    readingOrderPages.push({ pageNumber, text: pageText, lines });
  }

  // 与教师端 buildTextParseResult.ts::assembleDocumentText 同一个拼接实现：整卷剔除重复页眉页脚，
  // 再按「逐页文本用 \n 相连」换算整卷绝对偏移量（含 10d 的行顶/行底/栏边界）。
  const { fullText, pageBreaks, lineSpans, removedFurniture } = assembleTextLayerPages(readingOrderPages);
  // 与教师端 buildTextParseResult.ts 共用同一条整卷流水线（题目、材料、诊断、图片分区、框并图）。
  const { sections, questions: associations, materials, diagnostics, looseImages } = parseTextLayerDocument({
    fullText,
    pageBreaks,
    lineSpans,
    images: allImages,
  });
  const questions = associations.map(({ question: q, images, zones }) => ({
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
    // 按坐标归属到这道题的图片（10e：见 imageZones.ts，空档里的图不在这里、在顶层 looseImages）。
    // roleHint 只区分答案区的图（"answer"）与题图（null）；option_key/kind/label 需要视觉路径确认或
    // 人工审核，纯几何归属阶段留空——后端 deserialize_parsed_image() 对这几个字段都是可选的（.get() 取不到时为 None）。
    images: images.map((img, index) => ({
      imageId: img.imageId,
      pageNumber: img.pageNumber,
      x: img.box.x,
      y: img.box.y,
      width: img.box.width,
      height: img.box.height,
      nativeWidth: img.nativeWidth,
      nativeHeight: img.nativeHeight,
      roleHint: roleHintOf(zones[index] ?? "question") as string | null,
      optionKey: null as string | null,
      kind: null as string | null,
      label: null as string | null,
    })),
    tags: [] as string[],
    confidence: 1.0,
    answerSource: q.answerSource,
    // 10d §1.1：逐页、逐段（题面 / 答案区）的题目框，与 buildTextParseResult.ts 同形状。
    spans: q.spans.map((span) => ({
      pageNumber: span.pageNumber,
      part: span.part,
      bbox: { x: span.bbox.x, y: span.bbox.y, width: span.bbox.width, height: span.bbox.height },
    })),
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
    // 10d §1.1：疑似吞题 / 疑似漏识别题号，审核台漏题检查条的数据来源之一。
    diagnostics: diagnostics.map((d) => ({
      kind: d.kind,
      sectionLabel: d.sectionLabel,
      number: d.number,
      pageNumber: d.pageNumber,
      y: d.y,
      text: d.text,
    })),
    // 10d §三：阅读材料（节首 / 显式说明 / 两题之间），成员题号是路径 A 的假设，由视觉核实。
    materials: materials.map((m) => ({
      materialKey: m.materialKey,
      sectionLabel: m.sectionLabel,
      content: m.content,
      pageNumber: m.pageNumber,
      spans: m.spans.map((span) => ({
        pageNumber: span.pageNumber,
        part: span.part,
        bbox: { x: span.bbox.x, y: span.bbox.y, width: span.bbox.width, height: span.bbox.height },
      })),
      memberNumbers: [...m.memberNumbers],
      origin: m.origin,
    })),
    // 10e §1.3：空档里的图（上一题答案区之后 / 下一题带引用提示词 / 节首），不自动绑定，等教师在审核台处理。
    looseImages: looseImages.map((l) => ({
      imageId: l.image.imageId,
      pageNumber: l.image.pageNumber,
      bbox: { x: l.image.box.x, y: l.image.box.y, width: l.image.box.width, height: l.image.box.height },
      nativeWidth: l.image.nativeWidth,
      nativeHeight: l.image.nativeHeight,
      before: l.before ? { sectionLabel: l.before.sectionLabel, number: l.before.number } : null,
      after: l.after ? { sectionLabel: l.after.sectionLabel, number: l.after.number } : null,
      suggested: l.suggested,
      reason: l.reason,
    })),
  };

  writeFileSync(join(outDir, `${stem}.text_parse_result.json`), JSON.stringify(textParseResult, null, 2));
  writeFileSync(
    join(outDir, `${stem}.pages.json`),
    JSON.stringify(
      pages.map((p) => ({
        pageNumber: p.pageNumber,
        textLayer: { text: p.text },
        imageHypotheses: { hints: p.imageHints },
        jpegFile: `${stem}.p${p.pageNumber}.jpg`,
        jpegWidth: p.jpegWidth,
        jpegHeight: p.jpegHeight,
      })),
      null,
      2,
    ),
  );

  console.log(
    `${stem}: ${pdf.numPages} 页，解析出 ${questions.length} 道题，` +
      `${sections.length} 个节，${pages.reduce((n, p) => n + p.imageHints.length, 0)} 组图片候选，` +
      `${diagnostics.length} 条解析诊断，${materials.length} 则材料，${looseImages.length} 张待绑定图片，` +
      `剔除页眉页脚 ${removedFurniture.length} 行`,
  );
  console.log(`OPS 常量健全性检查（应为数字）：save=${OPS.save}`);
}

await main();
