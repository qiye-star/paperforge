import { describe, expect, it } from "vitest";
import type { PositionedImage } from "./associateImages";
import {
  classifyImageZones,
  hasReferenceCue,
  REFERENCE_CUE_WORDS,
  roleHintOf,
  type ImagePlacement,
  type ZoneBlock,
} from "./imageZones";
import type { QuestionPart } from "./parseQuestions";

/** 一行：页码、行顶、段；行高统一 1.4（与真卷正文字号相近）。 */
interface Row {
  top: number;
  part?: QuestionPart;
  page?: number;
}

const LINE_HEIGHT = 1.4;

/** 一道题：第一行是题号行（`leadRows` 行前导行排在它前面）。 */
function question(stem: string, rows: readonly Row[], leadRows = 0): ZoneBlock {
  const lines = rows.map((row) => ({
    band: { pageNumber: row.page ?? 1, top: row.top, bottom: row.top + LINE_HEIGHT },
    part: row.part ?? ("question" as QuestionPart),
  }));
  return { kind: "question", layout: { anchor: lines[leadRows]?.band ?? null, lines }, stem };
}

function image(y: number, height: number, pageNumber = 1): PositionedImage {
  return { pageNumber, box: { x: 10, y, width: 60, height } };
}

/** 答案卷里的一道题：题号行、选项行，答案区两行（正确答案 / 解析）。 */
function answeredQuestion(stem: string, top: number, page = 1): ZoneBlock {
  return question(stem, [
    { top, page },
    { top: top + 2, page },
    { top: top + 10, part: "answer", page },
    { top: top + 12, part: "answer", page },
  ]);
}

function classifyOne(img: PositionedImage, blocks: readonly ZoneBlock[]): ImagePlacement | undefined {
  return classifyImageZones([img], blocks)[0];
}

describe("classifyImageZones——归本题的三类", () => {
  const blocks = [answeredQuestion("第一题", 10), answeredQuestion("第二题", 50)];

  it("中心落在题号行行顶 ~ 行底之内 → inline（图比字高、顶边在行顶之上也算，2020答案 第 15 题的音符）", () => {
    // 题号行 10 ~ 11.4；图 9.2 ~ 11.8，中心 10.5。
    expect(classifyOne(image(9.2, 2.6), blocks)).toEqual({ kind: "question", block: 0, zone: "inline" });
  });

  it("题号行之后、答案区之前 → question（题干下方的图片选项）", () => {
    expect(classifyOne(image(14, 5), blocks)).toEqual({ kind: "question", block: 0, zone: "question" });
  });

  it("答案区里、下面还有本题的解析 → answer；中心压在最后一行解析上也算 answer", () => {
    // 答案区 20 ~ 21.4、22 ~ 23.4。
    expect(classifyOne(image(21.2, 0.8), blocks)).toEqual({ kind: "question", block: 0, zone: "answer" });
    expect(classifyOne(image(22.2, 1), blocks)).toEqual({ kind: "question", block: 0, zone: "answer" });
  });

  it("roleHint：只有 answer 是 \"answer\"", () => {
    expect(roleHintOf("answer")).toBe("answer");
    expect(roleHintOf("question")).toBeNull();
    expect(roleHintOf("inline")).toBeNull();
  });
});

describe("classifyImageZones——空档（gap）", () => {
  it("有答案区的题：最后一行文字的行底之后、下一题之前 → loose / after_answer；下一题无提示词时 suggested = null", () => {
    const blocks = [answeredQuestion("第一题", 10), answeredQuestion("下列词语书写正确的一项是", 50)];
    expect(classifyOne(image(30, 10), blocks)).toEqual({
      kind: "loose",
      before: 0,
      after: 1,
      reason: "after_answer",
      suggested: null,
    });
  });

  it("下一题题干带引用提示词 → suggested = after（2021答案 第 12 页：「以下说法正确的是」）", () => {
    const blocks = [answeredQuestion("第一题", 10), answeredQuestion("以下说法正确的是()", 50)];
    expect(classifyOne(image(30, 10), blocks)).toMatchObject({ kind: "loose", reason: "after_answer", suggested: "after" });
  });

  it("跨页：上一题的答案区在上一页结束，下一页页首的图 → 空档；卷末的空档图 after = null", () => {
    const blocks = [answeredQuestion("第一题", 70, 1), answeredQuestion("第二题", 40, 2)];
    expect(classifyOne(image(5, 10, 2), blocks)).toMatchObject({ kind: "loose", before: 0, after: 1 });
    expect(classifyOne(image(80, 10, 2), blocks)).toMatchObject({ kind: "loose", before: 1, after: null });
  });

  it("跨页：本题下一页还有文字（选项在图下方）→ 仍是本题的题图", () => {
    const blocks = [
      question("第一题", [
        { top: 90, page: 1 },
        { top: 20, page: 2 },
        { top: 30, page: 2, part: "answer" },
      ]),
    ];
    expect(classifyOne(image(3, 10, 2), blocks)).toEqual({ kind: "question", block: 0, zone: "question" });
  });

  it("没有答案区的题（纯试卷）：下一题不带提示词 → 照旧归上一题（题图）；带提示词 → loose / cued_next_stem", () => {
    const plain = [question("第一题", [{ top: 10 }, { top: 12 }]), question("下列词语书写正确的一项是", [{ top: 50 }])];
    expect(classifyOne(image(20, 20), plain)).toEqual({ kind: "question", block: 0, zone: "question" });
    const cued = [question("第一题", [{ top: 10 }, { top: 12 }]), question("Which picture shows the poem?", [{ top: 50 }])];
    expect(classifyOne(image(20, 20), cued)).toEqual({
      kind: "loose",
      before: 0,
      after: 1,
      reason: "cued_next_stem",
      suggested: "after",
    });
  });

  it("前导行（题号之前、属于本题题干的短句）也是本题的起点：落在前导行与题号行之间的图归本题", () => {
    const blocks = [
      answeredQuestion("第一题", 10),
      question("第二题", [{ top: 40 }, { top: 60 }, { top: 62 }], 1),
    ];
    expect(classifyOne(image(45, 10), blocks)).toEqual({ kind: "question", block: 1, zone: "question" });
  });
});

describe("classifyImageZones——节标记与材料", () => {
  it("题目节节首（节标记之后、第一题之前）→ loose / section_leading，before = null", () => {
    const blocks: ZoneBlock[] = [
      { kind: "section", start: { pageNumber: 1, y: 5 }, isQuestionSection: true },
      question("阅读短文，回答问题", [{ top: 50 }]),
    ];
    expect(classifyOne(image(10, 30), blocks)).toEqual({
      kind: "loose",
      before: null,
      after: 1,
      reason: "section_leading",
      suggested: "after",
    });
  });

  it("非题目节（考情汇总）里、以及第一个块之前的图不归任何人", () => {
    const blocks: ZoneBlock[] = [
      { kind: "section", start: { pageNumber: 1, y: 20 }, isQuestionSection: false },
      { kind: "section", start: { pageNumber: 2, y: 5 }, isQuestionSection: true },
      question("第一题", [{ top: 10, page: 2 }]),
    ];
    expect(classifyOne(image(2, 10), blocks)).toEqual({ kind: "none" });
    expect(classifyOne(image(40, 30), blocks)).toEqual({ kind: "none" });
  });

  it("节从第一个题号开始（结构推断出的节，节标记与第一题同起点）：题号行上的图归题目、不算节首", () => {
    const blocks: ZoneBlock[] = [
      { kind: "section", start: { pageNumber: 1, y: 10 }, isQuestionSection: true },
      answeredQuestion("第一题", 10),
    ];
    expect(classifyOne(image(9.8, 1.6), blocks)).toEqual({ kind: "question", block: 1, zone: "inline" });
  });

  it("落在共用材料范围里的图归材料（10d）；上一题答案区之后、材料之前的仍是空档，after 跳过材料指向下一题", () => {
    const blocks: ZoneBlock[] = [
      answeredQuestion("第一题", 10),
      { kind: "material", start: { pageNumber: 1, y: 40 } },
      answeredQuestion("第二题", 70),
    ];
    expect(classifyImageZones([image(45, 20), image(30, 5)], blocks)).toEqual([
      { kind: "material", block: 1 },
      { kind: "loose", before: 0, after: 2, reason: "after_answer", suggested: null },
    ]);
  });

  it("块的传入顺序不必单调（节首材料可能排在节标记之前）：内部按起点排序", () => {
    const blocks: ZoneBlock[] = [
      { kind: "section", start: { pageNumber: 1, y: 30 }, isQuestionSection: true },
      { kind: "material", start: { pageNumber: 1, y: 5 } },
      answeredQuestion("第一题", 30),
    ];
    expect(classifyOne(image(10, 10), blocks)).toEqual({ kind: "material", block: 1 });
    expect(classifyOne(image(30.2, 1), blocks)).toEqual({ kind: "question", block: 2, zone: "inline" });
  });

  it("没有位置的块（没有行 / start 为 null）不参与", () => {
    const blocks: ZoneBlock[] = [
      answeredQuestion("第一题", 10),
      question("第二题", []),
      { kind: "material", start: null },
    ];
    expect(classifyOne(image(30, 5), blocks)).toMatchObject({ kind: "loose", before: 0, after: null });
  });
});

describe("hasReferenceCue", () => {
  it("提示词表与规格 10e §1.2 逐字一致", () => {
    expect(REFERENCE_CUE_WORDS).toEqual([
      "文段",
      "文中",
      "短文",
      "材料",
      "阅读",
      "漫画",
      "如图",
      "下图",
      "图中",
      "下列说法",
      "以下说法",
      "横线",
      "这段",
      "这一段",
      "picture",
      "passage",
      "according to",
    ]);
  });

  it("中文提示词、英文不区分大小写、忽略空白", () => {
    expect(hasReferenceCue("下列说法与漫画《过沟》蕴含的哲理一致的是()")).toBe(true);
    expect(hasReferenceCue("文字横线处应该填？（）")).toBe(true);
    expect(hasReferenceCue("Which PICTURE shows the poem")).toBe(true);
    expect(hasReferenceCue("According  to the passage, …")).toBe(true);
    expect(hasReferenceCue("以 下 说 法正确的是")).toBe(true);
    expect(hasReferenceCue("下列词语书写全部正确的一项是")).toBe(false);
    expect(hasReferenceCue("Watch a video of sports.")).toBe(false);
  });
});
