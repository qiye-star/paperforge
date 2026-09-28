import { describe, expect, it } from "vitest";

import { diffDrafts, toggleChoice, type DraftAnswer } from "./answerDraft";

describe("diffDrafts", () => {
  it("只返回变了的题目，没变的不出现在结果里", () => {
    const saved = new Map<string, DraftAnswer>([
      ["q1", { questionId: "q1", text: "old" }],
      ["q2", { questionId: "q2", choiceKeys: ["A"] }],
    ]);
    const current = new Map<string, DraftAnswer>([
      ["q1", { questionId: "q1", text: "new" }], // 变了
      ["q2", { questionId: "q2", choiceKeys: ["A"] }], // 没变
      ["q3", { questionId: "q3", text: "x" }], // saved 里没有，算变了
    ]);

    expect(diffDrafts(saved, current)).toEqual([
      { questionId: "q1", text: "new" },
      { questionId: "q3", text: "x" },
    ]);
  });

  it("choiceKeys 顺序不同但集合相同时算没变", () => {
    const saved = new Map<string, DraftAnswer>([["q1", { questionId: "q1", choiceKeys: ["A", "B"] }]]);
    // current 顺序反过来，但集合还是 {A, B}——不应该被当成变了。
    const current = new Map<string, DraftAnswer>([["q1", { questionId: "q1", choiceKeys: ["B", "A"] }]]);

    expect(diffDrafts(saved, current)).toEqual([]);
  });

  it("choiceKeys 真的变了会被识别出来", () => {
    const saved = new Map<string, DraftAnswer>([["q1", { questionId: "q1", choiceKeys: ["A"] }]]);
    const current = new Map<string, DraftAnswer>([["q1", { questionId: "q1", choiceKeys: ["A", "B"] }]]);

    expect(diffDrafts(saved, current)).toEqual([{ questionId: "q1", choiceKeys: ["A", "B"] }]);
  });

  it("current 为空时结果为空", () => {
    const saved = new Map<string, DraftAnswer>([["q1", { questionId: "q1", text: "x" }]]);
    expect(diffDrafts(saved, new Map())).toEqual([]);
  });
});

describe("toggleChoice", () => {
  it("单选互斥：点其他选项直接替换，不保留原选中项", () => {
    expect(toggleChoice("single", [], "A")).toEqual(["A"]);
    expect(toggleChoice("single", ["A"], "B")).toEqual(["B"]);
  });

  it("单选：再点已选中的选项仍保持选中（不会变成漏答）", () => {
    expect(toggleChoice("single", ["A"], "A")).toEqual(["A"]);
  });

  it("多选：切换加入/移除，且按字母排序", () => {
    expect(toggleChoice("multiple", ["B"], "A")).toEqual(["A", "B"]);
    expect(toggleChoice("multiple", ["A", "B"], "A")).toEqual(["B"]);
    expect(toggleChoice("multiple", ["C", "A"], "B")).toEqual(["A", "B", "C"]);
  });

  it("多选：不改变传入的原数组（纯函数）", () => {
    const keys = ["A"];
    toggleChoice("multiple", keys, "B");
    expect(keys).toEqual(["A"]);
  });
});
