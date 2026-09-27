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

/** 校验「整份数组按 settings.sections 顺序分组」这条不变式：把每条目映射成它所在板块在
 * `sections` 里的次序，这串次序必须不下降——一旦某个次序又被更早的次序打断，说明同一板块
 * 的条目被拆成了两段，数组不再是按板块分组的（fix round 1 的 CRITICAL 问题）。 */
function isSectionGrouped(items: DraftItem[], sections: PaperSectionSettings[]): boolean {
  const rankOf = new Map(sections.map((s, i) => [s.id, i]));
  let maxSeenRank = -1;
  for (const item of items) {
    const rank = rankOf.get(item.sectionId) ?? Number.POSITIVE_INFINITY;
    if (rank < maxSeenRank) return false;
    maxSeenRank = Math.max(maxSeenRank, rank);
  }
  return true;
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

  it("插入到材料组中间时，分值按它实际落位的板块内序号取值（不是板块条目总数）", () => {
    // fix round 1 IMPORTANT：板块里已有 4 条（材料组 q1/q2 在前，q3/q4 在后）；
    // 新题 q5 按 materialOrder 插在 q1/q2 之后、q3/q4 之前——落位在板块内序号 2，
    // 不该按插入前的板块总数 4 去取 scoreSequence[4]。
    const sectionW = section({
      id: "W",
      acceptedTypes: ["answer"],
      scoreSequence: [10, 10, 10, 10, 12, 12, 14],
      defaultScore: 14,
    });
    const metaMap: Record<string, ItemMeta> = {
      q1: { type: "answer", materialId: "M1", materialOrder: 1 },
      q2: { type: "answer", materialId: "M1", materialOrder: 2 },
      q3: { type: "answer", materialId: null, materialOrder: null },
      q4: { type: "answer", materialId: null, materialOrder: null },
      q5: { type: "answer", materialId: "M1", materialOrder: 3 },
    };
    const groupMetaOf = (id: string) => metaMap[id]!;
    const items: DraftItem[] = [
      { questionId: "q1", sectionId: "W", score: 10 },
      { questionId: "q2", sectionId: "W", score: 10 },
      { questionId: "q3", sectionId: "W", score: 10 },
      { questionId: "q4", sectionId: "W", score: 10 },
    ];
    const result = insertItems(items, [sectionW], [{ questionId: "q5", meta: metaMap.q5! }], groupMetaOf);
    expect(result.map((it) => it.questionId)).toEqual(["q1", "q2", "q5", "q3", "q4"]);
    // 落位在板块内第 3 条（0-based 序号 2）→ scoreSequence[2] = 10，而不是插入前总数 4 对应的 scoreSequence[4] = 12。
    expect(result.find((it) => it.questionId === "q5")!.score).toBe(10);
  });

  it("插入两批混合题型后数组仍按板块顺序分组，up/down 不再失效（fix round 1 CRITICAL 复现）", () => {
    const zhongkaoSections = [
      section({ id: "choice", acceptedTypes: ["single", "multiple"] }),
      section({ id: "fill", acceptedTypes: ["fill"] }),
      section({ id: "answer", acceptedTypes: ["answer"] }),
    ];
    const metaMap: Record<string, ItemMeta> = {
      A: { type: "single", materialId: null, materialOrder: null },
      B: { type: "fill", materialId: null, materialOrder: null },
      C: { type: "single", materialId: null, materialOrder: null },
    };
    const metaOf = (id: string) => metaMap[id]!;
    let items: DraftItem[] = [];
    items = insertItems(
      items,
      zhongkaoSections,
      [
        { questionId: "A", meta: metaMap.A! },
        { questionId: "B", meta: metaMap.B! },
      ],
      metaOf,
    );
    items = insertItems(items, zhongkaoSections, [{ questionId: "C", meta: metaMap.C! }], metaOf);

    // C 是 single，落进 choice 板块，必须紧跟 A（同板块），不能插在 B（fill 板块）后面。
    expect(items.map((it) => it.questionId)).toEqual(["A", "C", "B"]);
    expect(isSectionGrouped(items, zhongkaoSections)).toBe(true);

    // 在这份分组正确的数组上，up/down 现在能正常工作：
    const movedUp = moveUnit(items, "C", -1, metaOf);
    expect(movedUp.map((it) => it.questionId)).toEqual(["C", "A", "B"]);
    const movedDown = moveUnit(items, "A", 1, metaOf);
    expect(movedDown.map((it) => it.questionId)).toEqual(["C", "A", "B"]);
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

  it("搬到更靠前的板块时，落进该板块已有条目之后（不是整份数组的物理末尾），数组仍按板块分组", () => {
    // fix round 1 CRITICAL：三个板块 A/B/C；把 C 板块的题搬到更靠前的 A 板块——
    // 如果只是简单 append 到数组末尾（旧实现），A 的条目就会被拆成两段（q1 与搬入的题之间隔着 B/C）。
    const threeSections = [
      section({ id: "A", scoreSequence: [], defaultScore: 3 }),
      section({ id: "B", scoreSequence: [], defaultScore: 4 }),
      section({ id: "C", scoreSequence: [1, 2], defaultScore: 9 }),
    ];
    const singleMeta: (id: string) => ItemMeta = () => ({ type: "single", materialId: null, materialOrder: null });
    const items: DraftItem[] = [
      { questionId: "q1", sectionId: "A", score: 3 },
      { questionId: "q2", sectionId: "B", score: 4 },
      { questionId: "q3", sectionId: "C", score: 1 },
    ];
    const result = moveToSection(items, threeSections, "q3", "A", singleMeta);
    expect(result.map((it) => it.questionId)).toEqual(["q1", "q3", "q2"]);
    expect(result.find((it) => it.questionId === "q3")).toEqual({ questionId: "q3", sectionId: "A", score: 3 });
    expect(isSectionGrouped(result, threeSections)).toBe(true);
  });
});

describe("insertItems / moveUnit / moveToSection / redistribute 的输出始终按板块顺序分组", () => {
  const sections = [
    section({ id: "choice", acceptedTypes: ["single", "multiple"] }),
    section({ id: "fill", acceptedTypes: ["fill"] }),
    section({ id: "answer", acceptedTypes: ["answer"] }),
  ];
  const metaMap: Record<string, ItemMeta> = {
    a1: { type: "single", materialId: null, materialOrder: null },
    a2: { type: "fill", materialId: null, materialOrder: null },
    a3: { type: "single", materialId: null, materialOrder: null },
    a4: { type: "answer", materialId: null, materialOrder: null },
    a5: { type: "fill", materialId: null, materialOrder: null },
  };
  const metaOf = (id: string) => metaMap[id]!;

  it("insertItems 多批交替插入后仍分组", () => {
    let items: DraftItem[] = [];
    items = insertItems(items, sections, [{ questionId: "a1", meta: metaMap.a1! }], metaOf);
    items = insertItems(items, sections, [{ questionId: "a2", meta: metaMap.a2! }], metaOf);
    items = insertItems(items, sections, [{ questionId: "a3", meta: metaMap.a3! }], metaOf);
    items = insertItems(items, sections, [{ questionId: "a4", meta: metaMap.a4! }], metaOf);
    items = insertItems(items, sections, [{ questionId: "a5", meta: metaMap.a5! }], metaOf);
    expect(isSectionGrouped(items, sections)).toBe(true);
  });

  it("moveUnit 在分组数组上移动后仍分组", () => {
    const items: DraftItem[] = [
      { questionId: "a1", sectionId: "choice", score: 5 },
      { questionId: "a3", sectionId: "choice", score: 5 },
      { questionId: "a2", sectionId: "fill", score: 5 },
      { questionId: "a4", sectionId: "answer", score: 5 },
    ];
    expect(isSectionGrouped(moveUnit(items, "a1", 1, metaOf), sections)).toBe(true);
    expect(isSectionGrouped(moveUnit(items, "a3", -1, metaOf), sections)).toBe(true);
  });

  it("moveToSection 后仍分组（前移与后移各一次）", () => {
    const items: DraftItem[] = [
      { questionId: "a1", sectionId: "choice", score: 5 },
      { questionId: "a2", sectionId: "fill", score: 5 },
      { questionId: "a4", sectionId: "answer", score: 5 },
    ];
    expect(isSectionGrouped(moveToSection(items, sections, "a4", "choice", metaOf), sections)).toBe(true);
    expect(isSectionGrouped(moveToSection(items, sections, "a1", "answer", metaOf), sections)).toBe(true);
  });

  it("redistribute 后仍分组", () => {
    const items: DraftItem[] = [
      { questionId: "a4", sectionId: "choice", score: 5 },
      { questionId: "a1", sectionId: "answer", score: 5 },
      { questionId: "a2", sectionId: "choice", score: 5 },
    ];
    expect(isSectionGrouped(redistribute(items, sections, metaOf), sections)).toBe(true);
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
