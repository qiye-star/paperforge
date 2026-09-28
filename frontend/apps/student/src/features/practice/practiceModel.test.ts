import { ApiError } from "@jianti/api-client";
import { describe, expect, it } from "vitest";

import {
  buildCreateBody,
  buildFirstRoundBody,
  buildMistakeRedoBody,
  buildSelfJudgeBody,
  practiceErrorMessage,
  sessionPhase,
} from "./practiceModel";

describe("buildCreateBody", () => {
  const base = { tags: ["一次函数"], subject: "数学", stage: "middle" as const, count: 10 };
  it("三种模式只带各自用得到的字段", () => {
    expect(buildCreateBody({ ...base, mode: "by_tag" })).toEqual({ mode: "by_tag", tags: ["一次函数"], count: 10 });
    expect(buildCreateBody({ ...base, mode: "by_mistake" })).toEqual({ mode: "by_mistake", count: 10 });
    expect(buildCreateBody({ ...base, mode: "random" })).toEqual({ mode: "random", count: 10, subject: "数学", stage: "middle" });
    expect(buildCreateBody({ ...base, mode: "random", subject: null, stage: null })).toEqual({ mode: "random", count: 10 });
  });
  it("题量夹在 5~30", () => {
    expect(buildCreateBody({ ...base, mode: "by_mistake", count: 2 }).count).toBe(5);
    expect(buildCreateBody({ ...base, mode: "by_mistake", count: 99 }).count).toBe(30);
  });
  it("错题重做：去重、最多 30 道", () => {
    const ids = Array.from({ length: 40 }, (_, index) => `q${index}`);
    const body = buildMistakeRedoBody([...ids, "q0"]);
    expect(body.questionIds).toHaveLength(30);
    expect(body.mode).toBe("by_mistake");
    expect(buildMistakeRedoBody(["a", "a"])).toEqual({ mode: "by_mistake", questionIds: ["a"], count: 5 });
  });
});

describe("两轮交卷", () => {
  it("sessionPhase：没交 = 作答中；有 results 无 score = 等你确认；finishedAt 或 score 有值 = 已完成", () => {
    expect(sessionPhase({ finishedAt: null, results: null })).toBe("answering");
    expect(sessionPhase({ finishedAt: null, results: { score: null, items: [] } })).toBe("confirming");
    expect(sessionPhase({ finishedAt: null, results: { score: 80, items: [] } })).toBe("finished");
    expect(sessionPhase({ finishedAt: "2026-09-28T08:00:00Z", results: null })).toBe("finished");
  });
  it("第一轮只带作答了的题；第二轮全部自判完才有请求体", () => {
    expect(buildFirstRoundBody(["a", "b", "c"], { a: { choiceKeys: ["B"] }, b: { text: "  " }, c: { text: "√2" } })).toEqual({
      answers: [
        { questionId: "a", choiceKeys: ["B"] },
        { questionId: "c", text: "√2" },
      ],
    });
    expect(buildSelfJudgeBody(["a", "b"], { a: true })).toBeNull();
    expect(buildSelfJudgeBody(["a", "b"], { a: true, b: false })).toEqual({
      answers: [
        { questionId: "a", selfJudgedCorrect: true },
        { questionId: "b", selfJudgedCorrect: false },
      ],
    });
  });
});

describe("practiceErrorMessage", () => {
  it("只按 code 分支", () => {
    expect(practiceErrorMessage(new ApiError("practice_no_questions", 422, "随便什么文案", {}))).toContain("没找到能练的题");
    expect(practiceErrorMessage(new ApiError("validation_failed", 422, "x", {}))).toContain("设置不太对");
    expect(practiceErrorMessage(new ApiError("something_else", 500, "没找到能练的题", {}))).toBe("出了点问题，稍后再试一次。");
    expect(practiceErrorMessage(new TypeError("fetch failed"))).toContain("网络");
  });
});
