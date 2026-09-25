import { describe, expect, it } from "vitest";
import { detectPaperAnswerPairs } from "./paper-answer-pairing";

describe("detectPaperAnswerPairs", () => {
  it("答案标记先于试卷标记：2020答案卷.pdf 被判成答案卷，不是试卷", () => {
    // 若实现先查试卷标记，`答案卷` 里的 `卷` 会把这份文件判成试卷——于是同一词干出现两份
    // 试卷、零份答案，一组都配不出来。这条断言正是为「检查顺序」这条规则而活的。
    const result = detectPaperAnswerPairs(["2020答案卷.pdf", "2020试卷.pdf"]);
    expect(result.groups).toEqual([
      { stem: "2020", paper: "2020试卷.pdf", answer: "2020答案卷.pdf" },
    ]);
    expect(result.unpaired).toEqual([]);
  });

  it("跨标记变体共享词干即可成组（试卷 + 参考答案 / 试题 + 答案）", () => {
    const result = detectPaperAnswerPairs([
      "2019试卷.pdf",
      "2019参考答案.pdf",
      "2020试题.pdf",
      "2020答案.pdf",
    ]);
    expect(result.groups).toEqual([
      { stem: "2019", paper: "2019试卷.pdf", answer: "2019参考答案.pdf" },
      { stem: "2020", paper: "2020试题.pdf", answer: "2020答案.pdf" },
    ]);
    expect(result.unpaired).toEqual([]);
  });

  it("长标记先剥：参考答案 / 答案卷 不会在词干里留下残字", () => {
    // 若先剥 `答案` 再不管，`2020答案卷` 会留下 `2020卷`，与 `2020答案` 的 `2020` 对不上，
    // 两组本该配上的文件会全部落进 unpaired。
    const result = detectPaperAnswerPairs([
      "2020答案卷.pdf",
      "2020试卷.pdf",
      "2021参考答案.pdf",
      "2021试卷.pdf",
    ]);
    expect(result.groups.map((g) => g.stem)).toEqual(["2020", "2021"]);
    expect(result.unpaired).toEqual([]);
  });

  it("单独的试卷没有答案 → unpaired", () => {
    const result = detectPaperAnswerPairs(["2020试卷.pdf"]);
    expect(result.groups).toEqual([]);
    expect(result.unpaired).toEqual(["2020试卷.pdf"]);
  });

  it("单独的答案卷没有试卷 → unpaired", () => {
    const result = detectPaperAnswerPairs(["2020答案.pdf"]);
    expect(result.groups).toEqual([]);
    expect(result.unpaired).toEqual(["2020答案.pdf"]);
  });

  it("多组配对全部识别，组按词干首次出现顺序", () => {
    const result = detectPaperAnswerPairs([
      "2021答案.pdf",
      "2020试卷.pdf",
      "2021试卷.pdf",
      "2020答案.pdf",
    ]);
    expect(result.groups).toEqual([
      { stem: "2021", paper: "2021试卷.pdf", answer: "2021答案.pdf" },
      { stem: "2020", paper: "2020试卷.pdf", answer: "2020答案.pdf" },
    ]);
    expect(result.unpaired).toEqual([]);
  });

  it("大小写与扩展名不影响词干匹配（Latin 词干 casefold，扩展名大小写无关）", () => {
    const result = detectPaperAnswerPairs(["MockA试卷.PDF", "mocka答案.pdf"]);
    expect(result.groups).toEqual([
      { stem: "mocka", paper: "MockA试卷.PDF", answer: "mocka答案.pdf" },
    ]);
    expect(result.unpaired).toEqual([]);
  });

  it("没有任何标记的文件原样进 unpaired，不被丢弃", () => {
    const result = detectPaperAnswerPairs(["数学笔记.pdf", "2020答案.pdf"]);
    expect(result.groups).toEqual([]);
    expect(result.unpaired).toEqual(["数学笔记.pdf", "2020答案.pdf"]);
  });

  it("同一词干、同一角色多出一份 → 先到先得，落选者进 unpaired", () => {
    const result = detectPaperAnswerPairs(["2020试卷.pdf", "2020试卷.pdf", "2020答案.pdf"]);
    expect(result.groups).toEqual([
      { stem: "2020", paper: "2020试卷.pdf", answer: "2020答案.pdf" },
    ]);
    expect(result.unpaired).toEqual(["2020试卷.pdf"]);
  });

  it("空输入 → 两组都为空", () => {
    expect(detectPaperAnswerPairs([])).toEqual({ groups: [], unpaired: [] });
  });
});
