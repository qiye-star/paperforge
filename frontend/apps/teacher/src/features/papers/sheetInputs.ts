/**
 * 两种数据来源 → `@jianti/domain::buildPaperSheetModel` 的输入（docs/rebuild/12 Task 10）。
 *
 * - `fromPrintData`：打印页，数据来自 `GET /papers/{id}/print-data?variant=…`（服务端已按变体裁剪，R12 第一道闸）。
 * - `fromDraft`：组卷页预览，数据来自草稿条目 + 题库卡片缓存（卡片带答案；学生卷由模型剥掉，R12 第二道闸）。
 *
 * 两者都是纯函数；排版（题号、材料成组、选项网格）全在 domain 模型里，这里只做字段搬运。
 */
import type { components } from "@jianti/api-client";
import type { DraftItem, SheetAsset, SheetItemInput, SheetMaterialInput } from "@jianti/domain";

type Schemas = components["schemas"];
type PaperPrintData = Schemas["PaperPrintDataOut"];
type BankQuestion = Schemas["BankQuestionOut"];

export type SheetInputs = { items: SheetItemInput[]; materials: SheetMaterialInput[] };

export function fromPrintData(data: PaperPrintData): SheetInputs {
  const items: SheetItemInput[] = data.items.map((item) => ({
    questionId: item.questionId,
    sectionId: item.sectionId,
    score: item.score,
    type: item.type,
    stem: item.stem,
    options: item.options.map((option) => ({ key: option.key, content: option.content })),
    answer: item.answer,
    analysis: item.analysis,
    materialId: item.materialId,
    assets: item.assets.map(
      (asset): SheetAsset => ({
        id: asset.id,
        role: asset.role,
        optionKey: asset.optionKey,
        label: asset.label,
        url: asset.url,
        width: asset.width,
        height: asset.height,
      }),
    ),
  }));
  const materials: SheetMaterialInput[] = data.materials.map((material) => ({
    id: material.id,
    content: material.content,
    assets: material.assets.map((asset) => ({
      id: asset.id,
      label: asset.label,
      url: asset.url,
      width: asset.width,
      height: asset.height,
    })),
  }));
  return { items, materials };
}

/** 条目的顺序、板块、分值取草稿；题面取卡片缓存。缓存里还没有的条目跳过（取到后再渲染）。 */
export function fromDraft(items: DraftItem[], questions: Record<string, BankQuestion>): SheetInputs {
  const sheetItems: SheetItemInput[] = [];
  const materials: SheetMaterialInput[] = [];
  const seenMaterials = new Set<string>();

  for (const item of items) {
    const question = questions[item.questionId];
    if (!question) continue;
    const material = question.material;
    sheetItems.push({
      questionId: item.questionId,
      sectionId: item.sectionId,
      score: item.score,
      type: question.type,
      stem: question.stem,
      options: (question.options ?? []).map((option) => ({ key: option.key, content: option.content })),
      answer: question.answer,
      analysis: question.analysis,
      materialId: material?.id ?? null,
      assets: question.assets.map(
        (asset): SheetAsset => ({
          id: asset.id,
          role: asset.role,
          optionKey: asset.optionKey,
          label: asset.label,
          url: asset.imageUrl,
          width: asset.width ?? null,
          height: asset.height ?? null,
        }),
      ),
    });
    if (material && !seenMaterials.has(material.id)) {
      seenMaterials.add(material.id);
      materials.push({
        id: material.id,
        content: material.content,
        assets: material.assets.map((asset) => ({
          id: asset.id,
          label: asset.label,
          url: asset.imageUrl,
          width: asset.width ?? null,
          height: asset.height ?? null,
        })),
      });
    }
  }
  return { items: sheetItems, materials };
}
