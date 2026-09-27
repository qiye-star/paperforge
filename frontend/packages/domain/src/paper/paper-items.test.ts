import { describe, expect, it } from "vitest";

import type { PaperSectionSettings } from "./paper-presets";
import {
  initialScore,
  insertItems,
  moveToSection,
  moveUnit,
  redistribute,
  removeItem,
  sectionForType,
  totalScore,
  type DraftItem,
  type ItemMeta,
} from "./paper-items";

function section(over: Partial<PaperSectionSettings> & { id: string }): PaperSectionSettings {
  return { title: `板块${over.id}`, acceptedTypes: [], defaultScore: 5, scoreSequence: [], ...over };
}

describe("initialScore", () => {
  const sectionA = section({ id: "A", scoreSequence: [10, 20], defaultScore: 5 });

  it("有对应位次的 scoreSequence 时取序列值", () => {
    expect(initialScore(sectionA, 0)).toBe(10);
    expect(initialScore(sectionA, 1)).toBe(20);
  });

  it("序列取不到时落回 defaultScore", () => {
    expect(initialScore(sectionA, 2)).toBe(5);
  });
});

describe("sectionForType", () => {
  const sections = [
    section({ id: "A", acceptedTypes: ["single", "multiple"] }),
    section({ id: "B", acceptedTypes: ["fill"] }),
    section({ id: "C", acceptedTypes: ["answer"] }),
  ];

  it("返回第一个接受该题型的板块", () => {
    expect(sectionForType(sections, "fill")).toBe("B");
    expect(sectionForType(sections, "answer")).toBe("C");
  });

  it("没有板块接受该题型时落回最后一个板块", () => {
    const noneAccepts = [section({ id: "A", acceptedTypes: ["single"] }), section({ id: "B", acceptedTypes: ["fill"] })];
    expect(sectionForType(noneAccepts, "answer")).toBe("B");
  });
});

describe("insertItems", () => {
  const sections = [section({ id: "A", acceptedTypes: ["single"], scoreSequence: [10, 20], defaultScore: 5 })];
  const metaOf = (): ItemMeta => ({ type: "single", materialId: null, materialOrder: null });

  it("新题进 sectionForType 的板块末尾，分值按 R4 序列取值", () => {
    let items: DraftItem[] = [];
    items = insertItems(items, sections, [{ questionId: "q1", meta: metaOf() }], metaOf);
    expect(items).toEqual([{ questionId: "q1", sectionId: "A", score: 10 }]);

    items = insertItems(items, sections, [{ questionId: "q2", meta: metaOf() }], metaOf);
    expect(items).toEqual([
      { questionId: "q1", sectionId: "A", score: 10 },
      { questionId: "q2", sectionId: "A", score: 20 },
    ]);

    items = insertItems(items, sections, [{ questionId: "q3", meta: metaOf() }], metaOf);
    expect(items.at(-1)).toEqual({ questionId: "q3", sectionId: "A", score: 5 });
  });

  it("已在卷上的题目被忽略，不重复插入", () => {
    const items: DraftItem[] = [{ questionId: "q1", sectionId: "A", score: 10 }];
    const result = insertItems(items, sections, [{ questionId: "q1", meta: metaOf() }], metaOf);
    expect(result).toEqual(items);
  });

  it("带材料且卷上已有同材料组：按 materialOrder 插入组内位置，板块跟组走", () => {
    const sectionB = section({ id: "B", acceptedTypes: ["fill"], scoreSequence: [], defaultScore: 4 });
    const metaMap: Record<string, ItemMeta> = {
      q4: { type: "fill", materialId: "M1", materialOrder: 1 },
      q5: { type: "fill", materialId: "M1", materialOrder: 2 },
      q6: { type: "fill", materialId: "M1", materialOrder: 0 },
      q7: { type: "fill", materialId: "M1", materialOrder: 3 },
    };
    const groupMetaOf = (id: string) => metaMap[id]!;
    const items: DraftItem[] = [
      { questionId: "q4", sectionId: "B", score: 4 },
      { questionId: "q5", sectionId: "B", score: 4 },
    ];
    const result = insertItems(
      items,
      [sectionB],
      [
        { questionId: "q6", meta: metaMap.q6! },
        { questionId: "q7", meta: metaMap.q7! },
      ],
      groupMetaOf,
    );
    expect(result.map((it) => it.questionId)).toEqual(["q6", "q4", "q5", "q7"]);
    expect(result.every((it) => it.sectionId === "B")).toBe(true);
  });
});

describe("moveUnit", () => {
  const metaOf = (materialId: string | null = null): ((id: string) => ItemMeta) => () => ({ type: "single", materialId, materialOrder: null });

  it("单题与相邻单题互换", () => {
    const items: DraftItem[] = [
      { questionId: "q1", sectionId: "A", score: 5 },
      { questionId: "q2", sectionId: "A", score: 5 },
      { questionId: "q3", sectionId: "A", score: 5 },
    ];
    const up = moveUnit(items, "q2", -1, metaOf());
    expect(up.map((it) => it.questionId)).toEqual(["q2", "q1", "q3"]);
    const down = moveUnit(items, "q2", 1, metaOf());
    expect(down.map((it) => it.questionId)).toEqual(["q1", "q3", "q2"]);
  });

  it("返回新数组，不改原数组", () => {
    const items: DraftItem[] = [
      { questionId: "q1", sectionId: "A", score: 5 },
      { questionId: "q2", sectionId: "A", score: 5 },
    ];
    const snapshot = items.map((it) => ({ ...it }));
    const result = moveUnit(items, "q2", -1, metaOf());
    expect(result).not.toBe(items);
    expect(items).toEqual(snapshot);
  });

  it("板块首/尾不动", () => {
    const items: DraftItem[] = [
      { questionId: "q1", sectionId: "A", score: 5 },
      { questionId: "q2", sectionId: "A", score: 5 },
    ];
    expect(moveUnit(items, "q1", -1, metaOf()).map((it) => it.questionId)).toEqual(["q1", "q2"]);
    expect(moveUnit(items, "q2", 1, metaOf()).map((it) => it.questionId)).toEqual(["q1", "q2"]);
  });

  it("跨板块边界不动", () => {
    const items: DraftItem[] = [
      { questionId: "q1", sectionId: "A", score: 5 },
      { questionId: "q2", sectionId: "B", score: 5 },
    ];
    expect(moveUnit(items, "q1", 1, metaOf()).map((it) => it.questionId)).toEqual(["q1", "q2"]);
  });

  it("与相邻材料组整体互换（单题上移遇到材料组）", () => {
    const metaMap: Record<string, ItemMeta> = {
      q1: { type: "single", materialId: null, materialOrder: null },
      q2: { type: "fill", materialId: "M1", materialOrder: 1 },
      q3: { type: "fill", materialId: "M1", materialOrder: 2 },
    };
    const groupMetaOf = (id: string) => metaMap[id]!;
    const items: DraftItem[] = [
      { questionId: "q1", sectionId: "A", score: 5 },
      { questionId: "q2", sectionId: "A", score: 4 },
      { questionId: "q3", sectionId: "A", score: 4 },
    ];
    const result = moveUnit(items, "q2", -1, groupMetaOf);
    expect(result.map((it) => it.questionId)).toEqual(["q2", "q3", "q1"]);
  });

  it("材料组整体移动（组下移，越过相邻单题）", () => {
    const metaMap: Record<string, ItemMeta> = {
      q1: { type: "single", materialId: null, materialOrder: null },
      q2: { type: "fill", materialId: "M1", materialOrder: 1 },
      q3: { type: "fill", materialId: "M1", materialOrder: 2 },
      q4: { type: "single", materialId: null, materialOrder: null },
    };
    const groupMetaOf = (id: string) => metaMap[id]!;
    const items: DraftItem[] = [
      { questionId: "q1", sectionId: "A", score: 5 },
      { questionId: "q2", sectionId: "A", score: 4 },
      { questionId: "q3", sectionId: "A", score: 4 },
      { questionId: "q4", sectionId: "A", score: 3 },
    ];
    const result = moveUnit(items, "q2", 1, groupMetaOf);
    expect(result.map((it) => it.questionId)).toEqual(["q1", "q4", "q2", "q3"]);
  });
});

describe("moveToSection", () => {
  const sections = [
    section({ id: "A", scoreSequence: [10, 20], defaultScore: 5 }),
    section({ id: "B", scoreSequence: [7], defaultScore: 4 }),
  ];
  const singleMetaOf: (id: string) => ItemMeta = () => ({ type: "single", materialId: null, materialOrder: null });

  it("单题搬到目标板块末尾，分值按目标板块重算", () => {
    const items: DraftItem[] = [{ questionId: "q1", sectionId: "A", score: 10 }];
    const result = moveToSection(items, sections, "q1", "B", singleMetaOf);
    expect(result).toEqual([{ questionId: "q1", sectionId: "B", score: 7 }]);
  });

  it("整个材料组搬到目标板块末尾，各自分值按目标板块的位次重算", () => {
    const metaMap: Record<string, ItemMeta> = {
      q1: { type: "single", materialId: null, materialOrder: null },
      q2: { type: "fill", materialId: "M1", materialOrder: 1 },
      q3: { type: "fill", materialId: "M1", materialOrder: 2 },
    };
    const groupMetaOf = (id: string) => metaMap[id]!;
    const items: DraftItem[] = [
      { questionId: "q1", sectionId: "A", score: 10 },
      { questionId: "q2", sectionId: "A", score: 20 },
      { questionId: "q3", sectionId: "A", score: 5 },
    ];
    const result = moveToSection(items, sections, "q2", "B", groupMetaOf);
    expect(result).toEqual([
      { questionId: "q1", sectionId: "A", score: 10 },
      { questionId: "q2", sectionId: "B", score: 7 },
      { questionId: "q3", sectionId: "B", score: 4 },
    ]);
  });
});

describe("redistribute", () => {
  it("按题型重新分配到接受该题型的板块，材料组跟组内第一题的题型走，分值按目标板块重算", () => {
    const sections = [
      section({ id: "S", acceptedTypes: ["single"], scoreSequence: [], defaultScore: 3 }),
      section({ id: "F", acceptedTypes: ["fill"], scoreSequence: [9], defaultScore: 4 }),
      section({ id: "W", acceptedTypes: ["answer"], scoreSequence: [], defaultScore: 8 }),
    ];
    const metaMap: Record<string, ItemMeta> = {
      q1: { type: "single", materialId: null, materialOrder: null },
      q2: { type: "fill", materialId: "M1", materialOrder: 1 },
      q3: { type: "single", materialId: "M1", materialOrder: 2 },
      q4: { type: "answer", materialId: null, materialOrder: null },
    };
    const metaOf = (id: string) => metaMap[id]!;
    const items: DraftItem[] = [
      { questionId: "q1", sectionId: "S", score: 1 },
      { questionId: "q2", sectionId: "S", score: 1 },
      { questionId: "q3", sectionId: "S", score: 1 },
      { questionId: "q4", sectionId: "S", score: 1 },
    ];
    const result = redistribute(items, sections, metaOf);
    expect(result).toEqual([
      { questionId: "q1", sectionId: "S", score: 3 },
      { questionId: "q2", sectionId: "F", score: 9 },
      { questionId: "q3", sectionId: "F", score: 4 },
      { questionId: "q4", sectionId: "W", score: 8 },
    ]);
  });
});

describe("removeItem", () => {
  it("按 questionId 移除，返回新数组", () => {
    const items: DraftItem[] = [
      { questionId: "q1", sectionId: "A", score: 5 },
      { questionId: "q2", sectionId: "A", score: 5 },
    ];
    const result = removeItem(items, "q1");
    expect(result).toEqual([{ questionId: "q2", sectionId: "A", score: 5 }]);
    expect(items).toHaveLength(2);
  });
});

describe("totalScore", () => {
  it("0.5 精度累加，无浮点误差", () => {
    const items: DraftItem[] = [
      { questionId: "q1", sectionId: "A", score: 12.5 },
      { questionId: "q2", sectionId: "A", score: 4.5 },
      { questionId: "q3", sectionId: "A", score: 3 },
      { questionId: "q4", sectionId: "A", score: 2.5 },
    ];
    expect(totalScore(items)).toBe(22.5);
  });

  it("空数组为 0", () => {
    expect(totalScore([])).toBe(0);
  });
});
