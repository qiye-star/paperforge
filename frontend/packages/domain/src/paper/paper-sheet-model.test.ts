import { describe, expect, it } from "vitest";

import type { PaperSectionSettings, PaperSettings } from "./paper-presets";
import { buildOptionGrid, buildPaperSheetModel, type SheetAsset, type SheetItemInput, type SheetMaterialInput } from "./paper-sheet-model";

function section(over: Partial<PaperSectionSettings> & { id: string }): PaperSectionSettings {
  return { title: `板块${over.id}`, acceptedTypes: ["single", "multiple", "fill", "answer"], defaultScore: 5, scoreSequence: [], ...over };
}

function settingsFixture(over: Partial<PaperSettings> = {}): PaperSettings {
  return {
    version: 1,
    presetKey: "classroom_quiz",
    subject: "数学",
    stage: "middle",
    columns: 1,
    showCandidateInfo: true,
    notice: "注意事项文本",
    sections: [section({ id: "A" })],
    ...over,
  };
}

function asset(over: Partial<SheetAsset> & { id: string; role: SheetAsset["role"] }): SheetAsset {
  return { optionKey: null, label: "", url: `http://x/${over.id}.png`, width: null, height: null, ...over };
}

function item(over: Partial<SheetItemInput> & { questionId: string; sectionId: string }): SheetItemInput {
  return {
    score: 5,
    type: "single",
    stem: "题干",
    options: [],
    answer: null,
    analysis: null,
    materialId: null,
    assets: [],
    ...over,
  };
}

describe("buildPaperSheetModel — 题号、材料分组、空板块", () => {
  const sections = [section({ id: "A" }), section({ id: "B" }), section({ id: "C" })];
  const q1 = item({ questionId: "q1", sectionId: "A", type: "single", score: 5, stem: "1+1=?" });
  const q2 = item({
    questionId: "q2",
    sectionId: "A",
    materialId: "M1",
    type: "fill",
    score: 4,
    stem: "根据材料填空",
    assets: [asset({ id: "ans2", role: "answer" })],
  });
  const q3 = item({ questionId: "q3", sectionId: "A", materialId: "M1", type: "fill", score: 4, stem: "根据材料填空2" });
  const q4 = item({ questionId: "q4", sectionId: "C", type: "answer", score: 10, stem: "解答题" });
  const material: SheetMaterialInput = {
    id: "M1",
    content: "材料正文",
    assets: [{ id: "matimg1", label: "材料图1", url: "http://x/matimg1.png", width: 100, height: 80 }],
  };

  const model = buildPaperSheetModel({
    title: "试卷标题",
    subtitle: "副标题",
    settings: settingsFixture({ sections }),
    items: [q1, q2, q3, q4],
    materials: [material],
    variant: "student",
  });

  it("空板块（B）不出现，非空板块的中文序号连续", () => {
    expect(model.sections.map((s) => s.id)).toEqual(["A", "C"]);
    expect(model.sections[0]!.heading).toBe("一、板块A");
    expect(model.sections[1]!.heading).toBe("二、板块C");
  });

  it("题号全卷连续跨板块，材料不占题号", () => {
    const blocksA = model.sections[0]!.blocks;
    expect(blocksA[0]).toMatchObject({ kind: "question", question: { questionId: "q1", number: 1 } });
    expect(blocksA[1]).toMatchObject({ kind: "material", materialId: "M1", heading: "阅读材料（第 2～3 题）" });
    expect(blocksA[2]).toMatchObject({ kind: "question", question: { questionId: "q2", number: 2 } });
    expect(blocksA[3]).toMatchObject({ kind: "question", question: { questionId: "q3", number: 3 } });

    const blocksC = model.sections[1]!.blocks;
    expect(blocksC[0]).toMatchObject({ kind: "question", question: { questionId: "q4", number: 4 } });
  });

  it("questionCount 与 totalScore", () => {
    expect(model.questionCount).toBe(4);
    expect(model.totalScore).toBe(23);
  });

  it("student 变体：材料块给正文与材料图，只出现一次，出现在组内第一题之前", () => {
    const blocksA = model.sections[0]!.blocks;
    const materialBlockIndex = blocksA.findIndex((b) => b.kind === "material");
    expect(materialBlockIndex).toBe(1);
    const materialBlock = blocksA[materialBlockIndex] as Extract<(typeof blocksA)[number], { kind: "material" }>;
    expect(materialBlock.content).toBe("材料正文");
    expect(materialBlock.assets).toEqual(material.assets);
    expect(blocksA.filter((b) => b.kind === "material")).toHaveLength(1);
  });

  it("student 变体：即使条目带 answer/analysis/role=answer 图，模型里 answer === null 且不含答案图（第二道闸）", () => {
    const q2Block = model.sections[0]!.blocks.find(
      (b) => b.kind === "question" && b.question.questionId === "q2",
    ) as Extract<(typeof model.sections)[number]["blocks"][number], { kind: "question" }>;
    expect(q2Block.question.answer).toBeNull();
    expect(q2Block.question.stemAssets).toEqual([]);
  });
});

describe("buildPaperSheetModel — answers 变体", () => {
  const sections = [section({ id: "A" })];
  const qAnswerAsset = asset({ id: "ans1", role: "answer", label: "答案图" });
  const qStemAsset = asset({ id: "stem1", role: "question", label: "题干图" });
  const qa = item({
    questionId: "qa",
    sectionId: "A",
    materialId: "M2",
    type: "answer",
    score: 10,
    stem: "解答题",
    answer: null,
    analysis: null,
    assets: [qAnswerAsset, qStemAsset],
  });
  const material: SheetMaterialInput = {
    id: "M2",
    content: "材料正文（解析卷不印）",
    assets: [{ id: "matimg2", label: "材料图2", url: "http://x/matimg2.png", width: null, height: null }],
  };

  const model = buildPaperSheetModel({
    title: "标题",
    subtitle: "",
    settings: settingsFixture({ sections }),
    items: [qa],
    materials: [material],
    variant: "answers",
  });

  it("answer.text/analysis 缺省为「未录入」，assets 只含 role=answer", () => {
    const block = model.sections[0]!.blocks.find((b) => b.kind === "question")!;
    if (block.kind !== "question") throw new Error("unreachable");
    expect(block.question.answer).toEqual({ text: "未录入", analysis: "未录入", assets: [qAnswerAsset] });
    expect(block.question.stemAssets).toEqual([qStemAsset]);
  });

  it("材料块 content === null、assets 为空，单题时 heading 用「（第 N 题）」单数形式", () => {
    const block = model.sections[0]!.blocks.find((b) => b.kind === "material")!;
    if (block.kind !== "material") throw new Error("unreachable");
    expect(block.content).toBeNull();
    expect(block.assets).toEqual([]);
    expect(block.heading).toBe("阅读材料（第 1 题）");
  });
});

describe("buildPaperSheetModel — showFillBlank / answerSpace / infoFields", () => {
  it("fill 题干无空位时 showFillBlank 为真，有空位时为假", () => {
    const withoutBlank = item({ questionId: "f1", sectionId: "A", type: "fill", stem: "1 + 1 = ?" });
    const withBlank = item({ questionId: "f2", sectionId: "A", type: "fill", stem: "1 + 1 = ____" });
    const model = buildPaperSheetModel({
      title: "t",
      subtitle: "",
      settings: settingsFixture(),
      items: [withoutBlank, withBlank],
      materials: [],
      variant: "student",
    });
    const questions = model.sections[0]!.blocks.filter((b) => b.kind === "question").map((b) => (b.kind === "question" ? b.question : null))!;
    expect(questions[0]!.showFillBlank).toBe(true);
    expect(questions[1]!.showFillBlank).toBe(false);
  });

  it("answer 题 answerSpace 为真，其余题型为假", () => {
    const answerQ = item({ questionId: "a1", sectionId: "A", type: "answer" });
    const singleQ = item({ questionId: "a2", sectionId: "A", type: "single" });
    const model = buildPaperSheetModel({
      title: "t",
      subtitle: "",
      settings: settingsFixture(),
      items: [answerQ, singleQ],
      materials: [],
      variant: "student",
    });
    const questions = model.sections[0]!.blocks.filter((b) => b.kind === "question").map((b) => (b.kind === "question" ? b.question : null))!;
    expect(questions[0]!.answerSpace).toBe(true);
    expect(questions[1]!.answerSpace).toBe(false);
  });

  it("showCandidateInfo=false 时 infoFields 为 []", () => {
    const model = buildPaperSheetModel({
      title: "t",
      subtitle: "",
      settings: settingsFixture({ showCandidateInfo: false }),
      items: [item({ questionId: "q1", sectionId: "A" })],
      materials: [],
      variant: "student",
    });
    expect(model.infoFields).toEqual([]);
  });

  it("showCandidateInfo=true 时 infoFields 取自预设", () => {
    const model = buildPaperSheetModel({
      title: "t",
      subtitle: "",
      settings: settingsFixture({ showCandidateInfo: true }),
      items: [item({ questionId: "q1", sectionId: "A" })],
      materials: [],
      variant: "student",
    });
    expect(model.infoFields).toEqual(["姓名", "班级", "得分"]);
  });

  it("notice 为空串时模型原样给出（不在这里过滤）", () => {
    const model = buildPaperSheetModel({
      title: "t",
      subtitle: "",
      settings: settingsFixture({ notice: "" }),
      items: [item({ questionId: "q1", sectionId: "A" })],
      materials: [],
      variant: "student",
    });
    expect(model.notice).toBe("");
  });
});

describe("buildOptionGrid", () => {
  it("A/B/D 三张选项图 → 四格 A B C(空) D", () => {
    const assets = [
      asset({ id: "a", role: "option", optionKey: "A" }),
      asset({ id: "b", role: "option", optionKey: "B" }),
      asset({ id: "d", role: "option", optionKey: "D" }),
    ];
    const grid = buildOptionGrid([], assets, 4);
    if (grid.mode !== "image") throw new Error("expected image mode");
    expect(grid.cells.map((c) => c.key)).toEqual(["A", "B", "C", "D"]);
    expect(grid.cells.find((c) => c.key === "C")!.asset).toBeNull();
    expect(grid.cells.find((c) => c.key === "A")!.asset).toEqual(assets[0]);
  });

  it("统一尺寸 = 该组图的最大高宽比", () => {
    const assets = [
      asset({ id: "a", role: "option", optionKey: "A", width: 100, height: 50 }),
      asset({ id: "b", role: "option", optionKey: "B", width: 100, height: 80 }),
    ];
    const grid = buildOptionGrid([], assets, 4);
    if (grid.mode !== "image") throw new Error("expected image mode");
    expect(grid.aspect).toBe(0.8);
  });

  it("无宽高数据时按 3:4（0.75）", () => {
    const assets = [asset({ id: "a", role: "option", optionKey: "A" })];
    const grid = buildOptionGrid([], assets, 4);
    if (grid.mode !== "image") throw new Error("expected image mode");
    expect(grid.aspect).toBe(0.75);
  });

  it("optionColumns=1 时按 2 列处理", () => {
    const assets = [asset({ id: "a", role: "option", optionKey: "A" })];
    const grid = buildOptionGrid([], assets, 1);
    if (grid.mode !== "image") throw new Error("expected image mode");
    expect(grid.columns).toBe(2);
  });

  it("有选项图时 mode === image，文字内容进 caption", () => {
    const assets = [asset({ id: "a", role: "option", optionKey: "A" })];
    const grid = buildOptionGrid([{ key: "A", content: "选项文字" }], assets, 4);
    if (grid.mode !== "image") throw new Error("expected image mode");
    expect(grid.cells.find((c) => c.key === "A")!.caption).toBe("选项文字");
  });

  it("只有文字选项 → mode === text 且保持数组原顺序", () => {
    const options = [
      { key: "B", content: "乙" },
      { key: "A", content: "甲" },
    ];
    const grid = buildOptionGrid(options, [], 4);
    expect(grid).toEqual({ mode: "text", options });
  });

  it("无选项无选项图 → mode === none", () => {
    expect(buildOptionGrid([], [], 4)).toEqual({ mode: "none" });
  });

  it("小写 key 归一成大写参与排序", () => {
    const assets = [asset({ id: "a", role: "option", optionKey: "a" }), asset({ id: "b", role: "option", optionKey: "B" })];
    const grid = buildOptionGrid([{ key: "a", content: "甲" }], assets, 4);
    if (grid.mode !== "image") throw new Error("expected image mode");
    expect(grid.cells.map((c) => c.key)).toEqual(["A", "B"]);
    expect(grid.cells.find((c) => c.key === "A")!.caption).toBe("甲");
  });

  // M-1（终审）：非字母 key 不能把网格弄坏——空 key 曾经让 Math.max 得到 NaN（零格、图全丢），
  // 低于 "A" 的 key 零格，"①" 这类 key 会铺出九千多格。
  function assetIds(grid: ReturnType<typeof buildOptionGrid>): (string | null)[] {
    if (grid.mode !== "image") throw new Error("expected image mode");
    return grid.cells.map((c) => c.asset?.id ?? null);
  }

  it("文字选项 key 为空串：字母图照常成格，不因 NaN 变成零格", () => {
    const assets = [asset({ id: "a", role: "option", optionKey: "A" }), asset({ id: "b", role: "option", optionKey: "B" })];
    const grid = buildOptionGrid([{ key: "", content: "无键" }, { key: "A", content: "甲" }], assets, 4);
    if (grid.mode !== "image") throw new Error("expected image mode");
    expect(assetIds(grid)).toEqual(["a", "b", null]);
    expect(grid.cells.map((c) => c.key)).toEqual(["A", "B", ""]);
    expect(grid.cells[2]!.caption).toBe("无键");
  });

  it("选项图 key 为 \"1\"：图不丢，追加为原样 key 的额外格", () => {
    const assets = [asset({ id: "one", role: "option", optionKey: "1" }), asset({ id: "two", role: "option", optionKey: "2" })];
    const grid = buildOptionGrid([{ key: "1", content: "一" }], assets, 4);
    if (grid.mode !== "image") throw new Error("expected image mode");
    expect(grid.cells.map((c) => c.key)).toEqual(["1", "2"]);
    expect(assetIds(grid)).toEqual(["one", "two"]);
    expect(grid.cells[0]!.caption).toBe("一");
  });

  it("选项图 key 为 \"①\"：格数有界（不铺到 U+2460），图照样上卷", () => {
    const assets = [asset({ id: "c1", role: "option", optionKey: "①" }), asset({ id: "c2", role: "option", optionKey: "②" })];
    const grid = buildOptionGrid([], assets, 4);
    if (grid.mode !== "image") throw new Error("expected image mode");
    expect(grid.cells.length).toBe(2);
    expect(grid.cells.map((c) => c.key)).toEqual(["①", "②"]);
    expect(assetIds(grid)).toEqual(["c1", "c2"]);
  });

  it("混合：字母格 A..最大字母在前，非字母图 / 重复字母图 / 无键图按原顺序追加，一张不丢", () => {
    const assets = [
      asset({ id: "x", role: "option", optionKey: "①" }),
      asset({ id: "a", role: "option", optionKey: "A" }),
      asset({ id: "c", role: "option", optionKey: "c" }),
      asset({ id: "a2", role: "option", optionKey: "A" }),
      asset({ id: "n", role: "option", optionKey: null }),
      asset({ id: "s", role: "question" }),
    ];
    const options = [
      { key: "A", content: "甲" },
      { key: "①", content: "圈一" },
      { key: "(3)", content: "只有文字" },
    ];
    const grid = buildOptionGrid(options, assets, 4);
    if (grid.mode !== "image") throw new Error("expected image mode");
    expect(grid.cells.map((c) => c.key)).toEqual(["A", "B", "C", "①", "A", "", "(3)"]);
    expect(assetIds(grid)).toEqual(["a", null, "c", "x", "a2", "n", null]);
    expect(grid.cells.map((c) => c.caption)).toEqual(["甲", "", "", "圈一", "", "", "只有文字"]);
    expect(grid.cells.length).toBeLessThanOrEqual(26 + assets.length + options.length);
  });
});
