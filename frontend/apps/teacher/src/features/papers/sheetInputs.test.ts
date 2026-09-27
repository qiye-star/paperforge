/**
 * `sheetInputs`（docs/rebuild/12 Task 10）：打印数据 / 组卷草稿 → `buildPaperSheetModel` 的输入。
 */
import { describe, expect, it } from "vitest";

import {
  makeBankAsset,
  makeBankMaterial,
  makeBankQuestion,
  makePrintAsset,
  makePrintData,
  makePrintItem,
  makePrintMaterial,
} from "./paperFixtures";
import { fromDraft, fromPrintData } from "./sheetInputs";

describe("fromPrintData", () => {
  it("逐字段搬运条目、题图与材料", () => {
    const data = makePrintData({
      items: [
        makePrintItem({
          questionId: "q-1",
          sectionId: "objective",
          score: 2.5,
          type: "single",
          stem: "题干 $x$",
          options: [{ key: "A", content: "1" }],
          answer: "A",
          analysis: "因为",
          materialId: "m-1",
          assets: [makePrintAsset({ id: "a-1", role: "option", optionKey: "A", label: "图A", width: null, height: null })],
        }),
      ],
      materials: [
        makePrintMaterial({
          id: "m-1",
          content: "阅读下文",
          assets: [{ id: "ma-1", label: "材料图", url: "https://files.example/ma-1.png", width: 10, height: 20 }],
        }),
      ],
    });

    expect(fromPrintData(data)).toEqual({
      items: [
        {
          questionId: "q-1",
          sectionId: "objective",
          score: 2.5,
          type: "single",
          stem: "题干 $x$",
          options: [{ key: "A", content: "1" }],
          answer: "A",
          analysis: "因为",
          materialId: "m-1",
          assets: [{ id: "a-1", role: "option", optionKey: "A", label: "图A", url: "https://files.example/a-1.png", width: null, height: null }],
        },
      ],
      materials: [
        { id: "m-1", content: "阅读下文", assets: [{ id: "ma-1", label: "材料图", url: "https://files.example/ma-1.png", width: 10, height: 20 }] },
      ],
    });
  });

  it("解析卷的材料 content = null 原样保留", () => {
    const data = makePrintData({ variant: "answers", materials: [makePrintMaterial({ content: null })] });
    expect(fromPrintData(data).materials).toEqual([{ id: "m-1", content: null, assets: [] }]);
  });
});

describe("fromDraft", () => {
  it("分值与板块取草稿条目，其余取题库卡片；imageUrl → url，缺宽高记 null", () => {
    const question = makeBankQuestion({
      id: "q-1",
      type: "fill",
      stem: "填空",
      answer: "3",
      analysis: "略",
      options: null,
      score: 99,
      assets: [
        makeBankAsset({ id: "ba-1", role: "question", imageUrl: "https://files.example/x.png", width: undefined, height: undefined }),
        makeBankAsset({ id: "ba-2", role: "answer", imageUrl: null, width: 5, height: 6, label: "答案图" }),
      ],
    });
    const result = fromDraft([{ questionId: "q-1", sectionId: "objective", score: 4 }], { "q-1": question });

    expect(result.items).toEqual([
      {
        questionId: "q-1",
        sectionId: "objective",
        score: 4,
        type: "fill",
        stem: "填空",
        options: [],
        answer: "3",
        analysis: "略",
        materialId: null,
        assets: [
          { id: "ba-1", role: "question", optionKey: null, label: "", url: "https://files.example/x.png", width: null, height: null },
          { id: "ba-2", role: "answer", optionKey: null, label: "答案图", url: null, width: 5, height: 6 },
        ],
      },
    ]);
    expect(result.materials).toEqual([]);
  });

  it("材料取 question.material，同一材料只出一份（按首次出现顺序）", () => {
    const m1 = makeBankMaterial({
      id: "m-1",
      content: "材料一",
      assets: [{ id: "mi-1", label: "图", imageUrl: "https://files.example/mi-1.png", width: 100, height: 50 }],
    });
    const m2 = makeBankMaterial({ id: "m-2", content: "材料二" });
    const questions = {
      "q-1": makeBankQuestion({ id: "q-1", material: m1 }),
      "q-2": makeBankQuestion({ id: "q-2", material: m1 }),
      "q-3": makeBankQuestion({ id: "q-3", material: m2 }),
    };
    const result = fromDraft(
      [
        { questionId: "q-1", sectionId: "objective", score: 5 },
        { questionId: "q-2", sectionId: "objective", score: 5 },
        { questionId: "q-3", sectionId: "objective", score: 5 },
      ],
      questions,
    );

    expect(result.items.map((item) => item.materialId)).toEqual(["m-1", "m-1", "m-2"]);
    expect(result.materials).toEqual([
      { id: "m-1", content: "材料一", assets: [{ id: "mi-1", label: "图", url: "https://files.example/mi-1.png", width: 100, height: 50 }] },
      { id: "m-2", content: "材料二", assets: [] },
    ]);
  });

  it("卡片缓存里没有的条目跳过（还没取到的题不渲染）", () => {
    const result = fromDraft(
      [
        { questionId: "q-1", sectionId: "objective", score: 5 },
        { questionId: "missing", sectionId: "objective", score: 5 },
      ],
      { "q-1": makeBankQuestion({ id: "q-1" }) },
    );
    expect(result.items.map((item) => item.questionId)).toEqual(["q-1"]);
  });

  it("文字选项保持原顺序", () => {
    const question = makeBankQuestion({
      options: [
        { key: "B", content: "乙" },
        { key: "A", content: "甲" },
      ],
    });
    const result = fromDraft([{ questionId: "q-1", sectionId: "objective", score: 5 }], { "q-1": question });
    expect(result.items[0]!.options).toEqual([
      { key: "B", content: "乙" },
      { key: "A", content: "甲" },
    ]);
  });
});
