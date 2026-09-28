import { describe, expect, it } from "vitest";

import { draftFromQuestion, draftPatch, isDirty, tagsChanged } from "./questionDraft";

const question = {
  id: "q1", type: "single", score: 3, number: "5", stem: "题干", answer: "A", analysis: "",
  options: [{ key: "A", content: "甲" }, { key: "B", content: "乙" }],
  tags: [{ id: "t1", name: "函数", source: "manual" }], status: "approved", sectionId: "s1",
} as unknown as Parameters<typeof draftFromQuestion>[0];

describe("questionDraft", () => {
  it("没改就是空补丁、不脏", () => {
    const draft = draftFromQuestion(question);
    expect(draftPatch(draft, draft)).toEqual({});
    expect(isDirty(draft, draft)).toBe(false);
  });

  it("只发改过的字段；分值转数字；永不发 status / sectionId / tagIds", () => {
    const original = draftFromQuestion(question);
    const draft = { ...original, stem: "新题干", score: "4.5", options: [...original.options, { key: "C", content: "丙" }] };
    const patch = draftPatch(original, draft);
    expect(patch).toEqual({ stem: "新题干", score: 4.5, options: [{ key: "A", content: "甲" }, { key: "B", content: "乙" }, { key: "C", content: "丙" }] });
    expect(patch).not.toHaveProperty("status");
    expect(patch).not.toHaveProperty("sectionId");
    expect(patch).not.toHaveProperty("tagIds");
  });

  it("改成非选择题时 options 发 null；分值不是数字时不发 score", () => {
    const original = draftFromQuestion(question);
    expect(draftPatch(original, { ...original, type: "fill" })).toEqual({ type: "fill", options: null });
    expect(draftPatch(original, { ...original, score: "abc" })).toEqual({});
  });

  it("标签按集合比较（顺序无关）；只改标签也算脏", () => {
    expect(tagsChanged(["a", "b"], ["b", "a"])).toBe(false);
    expect(tagsChanged(["a"], ["a", "c"])).toBe(true);
    const original = draftFromQuestion(question);
    expect(isDirty(original, { ...original, tags: [] })).toBe(true);
    expect(draftPatch(original, { ...original, tags: [] })).toEqual({});
  });
});
