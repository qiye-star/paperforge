/**
 * `paperReducer`/`paperFingerprint`/`deriveSaveStatus` 的纯 reducer 测试（docs/rebuild/12 Task 11，
 * 契约 §4.5）。`actions.reduce(paperReducer, state)` 风格：每个 `it` 只验证一个动作的效果。
 *
 * 夹具是本文件私有的（不放共享 `paperFixtures.ts`——那是 Task 10 file 结构表里别的任务的范围）。
 */
import { describe, expect, it } from "vitest";

import { newPaperSettings, presetByKey, type FetchedPreset, type PaperSectionSettings, type PaperSettings } from "@jianti/domain";
import type { BankQuestion, Paper, PaperTemplate } from "@jianti/api-client";

import { deriveSaveStatus, PAPER_ITEM_LIMIT, paperFingerprint, paperReducer, toWriteBody, type PaperDraft } from "./paperReducer";

// ---- 夹具 ----------------------------------------------------------------

function makeQuestion(over: Partial<BankQuestion> = {}): BankQuestion {
  return {
    id: "q-1",
    analysis: "解析",
    answer: "A",
    answerStatus: "present",
    assets: [],
    bbox: null,
    confidence: 0.9,
    document: {
      documentId: "doc-1",
      documentName: "2021答案.pdf",
      examType: null,
      grade: null,
      origin: "original",
      region: null,
      school: null,
      sourceRemoved: false,
      subject: null,
      textbook: null,
      year: null,
    },
    documentId: "doc-1",
    folderId: null,
    isVariation: false,
    material: null,
    merge: null,
    mergeOptOut: false,
    needsHumanReview: false,
    number: "1",
    options: null,
    pageNumber: 1,
    score: 5,
    sectionId: "sec-1",
    sources: [],
    status: "approved",
    stem: "题干",
    tags: [],
    type: "single",
    variation: null,
    variationBlockedReason: null,
    visibility: "private",
    ...over,
  };
}

function section(over: Partial<PaperSectionSettings> & { id: string }): PaperSectionSettings {
  return { title: `板块${over.id}`, acceptedTypes: [], defaultScore: 5, scoreSequence: [], ...over };
}

const CLASSROOM_QUIZ_SETTINGS: PaperSettings = {
  version: 1,
  presetKey: "classroom_quiz",
  presetVersion: 1,
  subject: "数学",
  stage: "middle",
  columns: 1,
  showCandidateInfo: true,
  notice: "请在规定时间内完成，保持卷面整洁。",
  sections: [
    section({ id: "objective", title: "客观题", acceptedTypes: ["single", "multiple", "fill"], defaultScore: 5 }),
    section({ id: "subjective", title: "解答题", acceptedTypes: ["answer"], defaultScore: 10 }),
  ],
};

function emptyDraft(over: Partial<PaperDraft> = {}): PaperDraft {
  return {
    paperId: null,
    folderId: null,
    title: "期中练习",
    subtitle: "",
    settings: CLASSROOM_QUIZ_SETTINGS,
    items: [],
    questions: {},
    selectedQuestionId: null,
    ...over,
  };
}

// ---- addQuestions ---------------------------------------------------------

describe("addQuestions", () => {
  it("按题型进对应板块、分值取 scoreSequence/defaultScore", () => {
    const single = makeQuestion({ id: "q1", type: "single" });
    const answer = makeQuestion({ id: "q2", type: "answer" });
    let state = emptyDraft();
    state = paperReducer(state, { type: "addQuestions", questions: [single, answer] });
    expect(state.items).toEqual([
      { questionId: "q1", sectionId: "objective", score: 5 },
      { questionId: "q2", sectionId: "subjective", score: 10 },
    ]);
    expect(state.questions.q1).toBe(single);
    expect(state.questions.q2).toBe(answer);
  });

  it("已在卷上的题目被忽略", () => {
    const q1 = makeQuestion({ id: "q1", type: "single" });
    let state = emptyDraft();
    state = paperReducer(state, { type: "addQuestions", questions: [q1] });
    const again = paperReducer(state, { type: "addQuestions", questions: [q1] });
    expect(again.items).toEqual(state.items);
  });

  it("材料小题贴组：同一次调用里后加入的题也能查到先加入的题的 meta（合并 map）", () => {
    const material = { id: "m1", content: "材料", assets: [], memberQuestionIds: ["q1", "q2"] };
    const q1 = makeQuestion({ id: "q1", type: "fill", material });
    const q2 = makeQuestion({ id: "q2", type: "fill", material });
    let state = emptyDraft();
    // 一次性同批加入材料组的两道小题：insertItems 内部对同批 added 里的题调用 metaOf 时，
    // 必须查到「本次也在新增」的另一道题的材料信息（否则贴组会失败）。
    state = paperReducer(state, { type: "addQuestions", questions: [q1, q2] });
    expect(state.items.map((item) => item.questionId)).toEqual(["q1", "q2"]);
    expect(state.items.every((item) => item.sectionId === "objective")).toBe(true);
  });
});

// ---- moveItem --------------------------------------------------------------

describe("moveItem", () => {
  it("单元移动", () => {
    const q1 = makeQuestion({ id: "q1", type: "single" });
    const q2 = makeQuestion({ id: "q2", type: "single" });
    let state = emptyDraft();
    state = paperReducer(state, { type: "addQuestions", questions: [q1, q2] });
    const moved = paperReducer(state, { type: "moveItem", id: "q2", delta: -1 });
    expect(moved.items.map((item) => item.questionId)).toEqual(["q2", "q1"]);
  });

  it("到板块边界不动", () => {
    const q1 = makeQuestion({ id: "q1", type: "single" });
    let state = emptyDraft();
    state = paperReducer(state, { type: "addQuestions", questions: [q1] });
    const moved = paperReducer(state, { type: "moveItem", id: "q1", delta: -1 });
    expect(moved.items).toEqual(state.items);
  });
});

// ---- setItemSection ---------------------------------------------------------

describe("setItemSection", () => {
  it("整组搬到目标板块、分值按目标板块重算", () => {
    const q1 = makeQuestion({ id: "q1", type: "single" });
    let state = emptyDraft();
    state = paperReducer(state, { type: "addQuestions", questions: [q1] });
    const moved = paperReducer(state, { type: "setItemSection", id: "q1", sectionId: "subjective" });
    expect(moved.items).toEqual([{ questionId: "q1", sectionId: "subjective", score: 10 }]);
  });
});

// ---- setItemScore ---------------------------------------------------------

describe("setItemScore", () => {
  function draftWithItem(): PaperDraft {
    const q1 = makeQuestion({ id: "q1", type: "single" });
    return paperReducer(emptyDraft(), { type: "addQuestions", questions: [q1] });
  }

  it("合法分值（0.5 步长、0..100 内）正常更新", () => {
    const state = draftWithItem();
    const updated = paperReducer(state, { type: "setItemScore", id: "q1", score: 7.5 });
    expect(updated.items[0]!.score).toBe(7.5);
  });

  it("越界（< 0 或 > 100）时状态不变", () => {
    const state = draftWithItem();
    expect(paperReducer(state, { type: "setItemScore", id: "q1", score: -1 })).toBe(state);
    expect(paperReducer(state, { type: "setItemScore", id: "q1", score: 100.5 })).toBe(state);
  });

  it("非 0.5 步长时状态不变", () => {
    const state = draftWithItem();
    expect(paperReducer(state, { type: "setItemScore", id: "q1", score: 3.3 })).toBe(state);
  });

  it("NaN 时状态不变", () => {
    const state = draftWithItem();
    expect(paperReducer(state, { type: "setItemScore", id: "q1", score: Number.NaN })).toBe(state);
  });
});

// ---- addSection / removeSection / updateSection ----------------------------

describe("addSection", () => {
  it("生成唯一 id，两次调用互不相同", () => {
    let state = emptyDraft();
    state = paperReducer(state, { type: "addSection" });
    const first = state.settings.sections.at(-1)!;
    state = paperReducer(state, { type: "addSection" });
    const second = state.settings.sections.at(-1)!;
    expect(first.id).not.toBe(second.id);
    expect(first.title).toBe("自定义板块");
    expect(first.acceptedTypes.sort()).toEqual(["answer", "fill", "multiple", "single"]);
    expect(first.defaultScore).toBe(5);
    expect(first.scoreSequence).toEqual([]);
    expect(state.settings.sections).toHaveLength(4);
  });
});

describe("removeSection", () => {
  it("条目并入前一板块", () => {
    const q1 = makeQuestion({ id: "q1", type: "answer" });
    let state = emptyDraft();
    state = paperReducer(state, { type: "addQuestions", questions: [q1] }); // -> subjective 板块
    state = paperReducer(state, { type: "removeSection", id: "subjective" });
    expect(state.settings.sections.map((s) => s.id)).toEqual(["objective"]);
    expect(state.items).toEqual([{ questionId: "q1", sectionId: "objective", score: 10 }]);
  });

  it("删第一个板块时并入后一个板块", () => {
    const q1 = makeQuestion({ id: "q1", type: "single" });
    let state = emptyDraft();
    state = paperReducer(state, { type: "addQuestions", questions: [q1] }); // -> objective 板块
    state = paperReducer(state, { type: "removeSection", id: "objective" });
    expect(state.settings.sections.map((s) => s.id)).toEqual(["subjective"]);
    expect(state.items).toEqual([{ questionId: "q1", sectionId: "subjective", score: 5 }]);
  });

  it("只剩一个板块时不动", () => {
    const state = emptyDraft({
      settings: { ...CLASSROOM_QUIZ_SETTINGS, sections: [CLASSROOM_QUIZ_SETTINGS.sections[0]!] },
    });
    const result = paperReducer(state, { type: "removeSection", id: "objective" });
    expect(result).toBe(state);
  });

  it("目标板块已有条目时，并入的条目排在目标板块末尾（§4.5，fix round 1 IMPORTANT 复现）", () => {
    // [o1(objective), s1(subjective)]，删 objective（第一个板块）→ 并入后一个板块 subjective，
    // 落在 s1 之后（不是排在 s1 之前）：[s1, o1]。
    const o1 = makeQuestion({ id: "o1", type: "single" });
    const s1 = makeQuestion({ id: "s1", type: "answer" });
    let state = emptyDraft();
    state = paperReducer(state, { type: "addQuestions", questions: [o1] }); // -> objective
    state = paperReducer(state, { type: "addQuestions", questions: [s1] }); // -> subjective
    expect(state.items.map((it) => it.questionId)).toEqual(["o1", "s1"]);

    const result = paperReducer(state, { type: "removeSection", id: "objective" });
    expect(result.settings.sections.map((s) => s.id)).toEqual(["subjective"]);
    expect(result.items).toEqual([
      { questionId: "s1", sectionId: "subjective", score: 10 },
      { questionId: "o1", sectionId: "subjective", score: 5 },
    ]);
  });

  it("材料组整体并入目标板块末尾，组内条目保持连续", () => {
    const material = { id: "m1", content: "材料", assets: [], memberQuestionIds: ["o1", "o2"] };
    const o1 = makeQuestion({ id: "o1", type: "fill", material });
    const o2 = makeQuestion({ id: "o2", type: "fill", material });
    const s1 = makeQuestion({ id: "s1", type: "answer" });
    let state = emptyDraft();
    state = paperReducer(state, { type: "addQuestions", questions: [o1, o2] }); // 材料组 -> objective
    state = paperReducer(state, { type: "addQuestions", questions: [s1] }); // -> subjective
    expect(state.items.map((it) => it.questionId)).toEqual(["o1", "o2", "s1"]);

    const result = paperReducer(state, { type: "removeSection", id: "objective" });
    expect(result.items.map((it) => it.questionId)).toEqual(["s1", "o1", "o2"]);
    expect(result.items.every((it) => it.sectionId === "subjective")).toBe(true);
  });
});

describe("updateSection", () => {
  it("改默认分不回写已有分值", () => {
    const q1 = makeQuestion({ id: "q1", type: "single" });
    let state = emptyDraft();
    state = paperReducer(state, { type: "addQuestions", questions: [q1] });
    expect(state.items[0]!.score).toBe(5);
    const updated = paperReducer(state, {
      type: "updateSection",
      id: "objective",
      patch: { defaultScore: 8 },
    });
    expect(updated.settings.sections.find((s) => s.id === "objective")!.defaultScore).toBe(8);
    expect(updated.items[0]!.score).toBe(5);
  });
});

// ---- setPreset / resetSectionsToPreset / applyTemplate ---------------------

describe("setPreset", () => {
  it("不动板块与条目", () => {
    const q1 = makeQuestion({ id: "q1", type: "single" });
    let state = emptyDraft();
    state = paperReducer(state, { type: "addQuestions", questions: [q1] });
    const updated = paperReducer(state, { type: "setPreset", value: "daily_homework" });
    expect(updated.settings.sections).toBe(state.settings.sections);
    expect(updated.items).toBe(state.items);
  });

  it("注意事项等于旧预设默认文案时换成新预设默认文案", () => {
    const state = emptyDraft(); // notice === classroom_quiz 的默认文案
    const updated = paperReducer(state, { type: "setPreset", value: "daily_homework" });
    expect(updated.settings.notice).toBe("独立完成，写清必要步骤；订正时请使用不同颜色。");
    expect(updated.settings.presetKey).toBe("daily_homework");
  });

  it("注意事项已被教师改过时不换", () => {
    let state = emptyDraft();
    state = paperReducer(state, { type: "setNotice", value: "我自己写的注意事项" });
    const updated = paperReducer(state, { type: "setPreset", value: "daily_homework" });
    expect(updated.settings.notice).toBe("我自己写的注意事项");
  });
});

describe("resetSectionsToPreset", () => {
  it("按预设重排板块，题目按题型重新分配、分值重置", () => {
    const q1 = makeQuestion({ id: "q1", type: "answer" });
    let state = emptyDraft();
    state = paperReducer(state, { type: "addQuestions", questions: [q1] }); // subjective, score 10
    state = paperReducer(state, { type: "setItemScore", id: "q1", score: 20 }); // 教师改过分值
    const updated = paperReducer(state, { type: "resetSectionsToPreset" });
    expect(updated.settings.sections.map((s) => s.id)).toEqual(["objective", "subjective"]);
    expect(updated.items).toEqual([{ questionId: "q1", sectionId: "subjective", score: 10 }]);
  });
});

describe("applyTemplate", () => {
  it("换预设 + 板块结构 / 注意事项 / 分栏 / 考生信息栏，题目按题型重新分配、分值按 R4 重置", () => {
    const q1 = makeQuestion({ id: "q1", type: "single" });
    let state = emptyDraft();
    state = paperReducer(state, { type: "addQuestions", questions: [q1] });

    const template: PaperTemplate = {
      id: "tpl-1",
      name: "我的模板",
      subject: "数学",
      stage: "middle",
      presetKey: "gaokao_math",
      adjustables: {
        columns: 2,
        showCandidateInfo: false,
        notice: "模板注意事项",
        sections: [
          { id: "choice", title: "选择题", acceptedTypes: ["single", "multiple"], defaultScore: 4, scoreSequence: [] },
          { id: "answer", title: "解答题", acceptedTypes: ["answer"], defaultScore: 10, scoreSequence: [] },
        ],
      },
      createdAt: "2026-01-01T00:00:00Z",
      updatedAt: "2026-01-01T00:00:00Z",
    };

    const updated = paperReducer(state, { type: "applyTemplate", template });
    expect(updated.settings.presetKey).toBe("gaokao_math");
    expect(updated.settings.columns).toBe(2);
    expect(updated.settings.showCandidateInfo).toBe(false);
    expect(updated.settings.notice).toBe("模板注意事项");
    expect(updated.settings.sections.map((s) => s.id)).toEqual(["choice", "answer"]);
    expect(updated.items).toEqual([{ questionId: "q1", sectionId: "choice", score: 4 }]);
  });
});

// ---- applySmartFill ---------------------------------------------------------

describe("applySmartFill", () => {
  it("按给定 sectionId/score 追加并缓存卡片", () => {
    const q1 = makeQuestion({ id: "q1", type: "single" });
    let state = emptyDraft();
    state = paperReducer(state, {
      type: "applySmartFill",
      additions: [{ sectionId: "objective", score: 5, question: q1 }],
    });
    expect(state.items).toEqual([{ questionId: "q1", sectionId: "objective", score: 5 }]);
    expect(state.questions.q1).toBe(q1);
  });

  it("按板块轮转返回的补题重新按板块分组，之后 moveItem 仍正常工作（fix round 1 CRITICAL 复现）", () => {
    const sections = [
      section({ id: "choice", acceptedTypes: ["single", "multiple"] }),
      section({ id: "answer", acceptedTypes: ["answer"] }),
    ];
    const c1 = makeQuestion({ id: "c1", type: "single" });
    const c2 = makeQuestion({ id: "c2", type: "single" });
    const a1 = makeQuestion({ id: "a1", type: "answer" });
    const a2 = makeQuestion({ id: "a2", type: "answer" });
    const c3 = makeQuestion({ id: "c3", type: "single" });
    const a3 = makeQuestion({ id: "a3", type: "answer" });
    const c4 = makeQuestion({ id: "c4", type: "single" });

    let state = emptyDraft({ settings: { ...CLASSROOM_QUIZ_SETTINGS, sections } });
    state = paperReducer(state, { type: "addQuestions", questions: [c1, c2] }); // -> choice
    state = paperReducer(state, { type: "addQuestions", questions: [a1] }); // -> answer
    expect(state.items.map((it) => it.questionId)).toEqual(["c1", "c2", "a1"]);

    // R16 按板块轮转返回：a2、c3、a3、c4——字面顺序追加会把它们原样接在数组末尾，打断
    // 「数组按 settings.sections 顺序分组」的不变式（之前 moveItem 在板块边界判断上会静默失效）。
    state = paperReducer(state, {
      type: "applySmartFill",
      additions: [
        { sectionId: "answer", score: 10, question: a2 },
        { sectionId: "choice", score: 5, question: c3 },
        { sectionId: "answer", score: 10, question: a3 },
        { sectionId: "choice", score: 5, question: c4 },
      ],
    });

    expect(state.items.map((it) => it.questionId)).toEqual(["c1", "c2", "c3", "c4", "a1", "a2", "a3"]);

    const movedUp = paperReducer(state, { type: "moveItem", id: "c3", delta: -1 });
    expect(movedUp.items.map((it) => it.questionId)).toEqual(["c1", "c3", "c2", "c4", "a1", "a2", "a3"]);

    const movedDown = paperReducer(state, { type: "moveItem", id: "c2", delta: 1 });
    expect(movedDown.items.map((it) => it.questionId)).toEqual(["c1", "c3", "c2", "c4", "a1", "a2", "a3"]);
  });
});

describe("applySmartFill——请求期间板块被删（M-2）", () => {
  it("sectionId 已不存在的补题按题型重新归到 sectionForType 的板块，分值取该板块的初始分，数组仍按板块分组", () => {
    const sections = [
      section({ id: "choice", acceptedTypes: ["single"], defaultScore: 3, scoreSequence: [3, 4, 6] }),
      section({ id: "answer", acceptedTypes: ["answer"], defaultScore: 12 }),
    ];
    const c1 = makeQuestion({ id: "c1", type: "single" });
    const a1 = makeQuestion({ id: "a1", type: "answer" });
    const c2 = makeQuestion({ id: "c2", type: "single" });
    const a2 = makeQuestion({ id: "a2", type: "answer" });
    let state = emptyDraft({ settings: { ...CLASSROOM_QUIZ_SETTINGS, sections } });
    state = paperReducer(state, { type: "addQuestions", questions: [c1, a1] });

    // 请求发出时还有 "gone" 板块，返回前被教师删掉了。
    state = paperReducer(state, {
      type: "applySmartFill",
      additions: [
        { sectionId: "gone", score: 99, question: c2 },
        { sectionId: "gone", score: 99, question: a2 },
      ],
    });

    expect(state.items).toEqual([
      { questionId: "c1", sectionId: "choice", score: 3 },
      { questionId: "c2", sectionId: "choice", score: 4 },
      { questionId: "a1", sectionId: "answer", score: 12 },
      { questionId: "a2", sectionId: "answer", score: 12 },
    ]);
    const known = new Set(sections.map((s) => s.id));
    expect(toWriteBody(state).items.every((item) => known.has(item.sectionId))).toBe(true);
  });
});

describe("每卷最多 500 题（M-4）", () => {
  function questions(prefix: string, count: number): BankQuestion[] {
    return Array.from({ length: count }, (_, i) => makeQuestion({ id: `${prefix}${i}`, type: "single" }));
  }

  it("addQuestions 超出上限：按顺序取能放下的，记下忽略了几道", () => {
    let state = emptyDraft();
    state = paperReducer(state, { type: "addQuestions", questions: questions("a", 498) });
    const batch = questions("b", 5);
    state = paperReducer(state, { type: "addQuestions", questions: batch });
    expect(PAPER_ITEM_LIMIT).toBe(500);
    expect(state.items).toHaveLength(500);
    expect(state.items.slice(-2).map((item) => item.questionId)).toEqual(["b0", "b1"]);
    expect(state.limitNotice?.dropped).toBe(3);
  });

  it("已在卷上的题不算超出；没超出时不产生提示；limitNotice 不进指纹", () => {
    let state = emptyDraft();
    state = paperReducer(state, { type: "addQuestions", questions: questions("a", 500) });
    expect(state.limitNotice ?? null).toBeNull();
    const again = paperReducer(state, { type: "addQuestions", questions: questions("a", 3) });
    expect(again.limitNotice ?? null).toBeNull();
    const over = paperReducer(state, { type: "addQuestions", questions: [makeQuestion({ id: "z", type: "single" })] });
    expect(over.items).toHaveLength(500);
    expect(over.limitNotice?.dropped).toBe(1);
    expect(paperFingerprint(over)).toBe(paperFingerprint(state));
    // 同样的超出再来一次也要能再提示一次（seq 递增，页面按引用变化弹提示）。
    const overAgain = paperReducer(over, { type: "addQuestions", questions: [makeQuestion({ id: "z", type: "single" })] });
    expect(overAgain.limitNotice).not.toBe(over.limitNotice);
  });

  it("applySmartFill 超出上限：按顺序取能放下的，记下忽略了几道", () => {
    let state = emptyDraft();
    state = paperReducer(state, { type: "addQuestions", questions: questions("a", 499) });
    state = paperReducer(state, {
      type: "applySmartFill",
      additions: questions("s", 3).map((question) => ({ sectionId: "objective", score: 5, question })),
    });
    expect(state.items).toHaveLength(500);
    expect(state.items.at(-1)!.questionId).toBe("s0");
    expect(state.limitNotice?.dropped).toBe(2);
  });
});

// ---- hydrate ---------------------------------------------------------------

describe("hydrate", () => {
  function paperOut(over: Partial<Paper> = {}): Paper {
    return {
      id: "p-1",
      folderId: "f-1",
      title: "期中练习",
      subtitle: "建议用时 90 分钟",
      settings: {
        version: 1,
        presetKey: "classroom_quiz",
        subject: "数学",
        stage: "middle",
        columns: 1,
        showCandidateInfo: true,
        notice: "请在规定时间内完成，保持卷面整洁。",
        sections: [
          { id: "objective", title: "客观题", acceptedTypes: ["single", "multiple", "fill"], defaultScore: 5 },
          { id: "subjective", title: "解答题", acceptedTypes: ["answer"], defaultScore: 10 },
        ],
      },
      items: [],
      totalScore: 0,
      createdAt: "2026-01-01T00:00:00Z",
      updatedAt: "2026-01-01T00:00:00Z",
      ...over,
    };
  }

  it("把 PaperOut 转成草稿，questions 缓存来自 items[*].question", () => {
    const q1 = makeQuestion({ id: "q1", type: "answer", score: 10 });
    const paper = paperOut({
      items: [{ questionId: "q1", sectionId: "subjective", score: 10, inBank: true, question: q1 }],
    });
    const state = paperReducer(emptyDraft(), { type: "hydrate", paper });
    expect(state.paperId).toBe("p-1");
    expect(state.folderId).toBe("f-1");
    expect(state.items).toEqual([{ questionId: "q1", sectionId: "subjective", score: 10 }]);
    expect(state.questions.q1).toBe(q1);
    expect(state.selectedQuestionId).toBeNull();
  });

  it("按 settings.sections 的次序稳定排序（不用 redistribute，不重排/不重置分值）", () => {
    const q1 = makeQuestion({ id: "q1", type: "answer" });
    const q2 = makeQuestion({ id: "q2", type: "single" });
    const q3 = makeQuestion({ id: "q3", type: "answer" });
    const paper = paperOut({
      items: [
        { questionId: "q1", sectionId: "subjective", score: 20, inBank: true, question: q1 },
        { questionId: "q2", sectionId: "objective", score: 3, inBank: true, question: q2 },
        { questionId: "q3", sectionId: "subjective", score: 15, inBank: true, question: q3 },
      ],
    });
    const state = paperReducer(emptyDraft(), { type: "hydrate", paper });
    // objective 排前面（settings.sections 次序），subjective 内部维持 q1/q3 原始相对顺序，分值原样保留。
    expect(state.items).toEqual([
      { questionId: "q2", sectionId: "objective", score: 3 },
      { questionId: "q1", sectionId: "subjective", score: 20 },
      { questionId: "q3", sectionId: "subjective", score: 15 },
    ]);
  });

  it("sectionId 不在板块里的条目归入第一个板块", () => {
    const q1 = makeQuestion({ id: "q1", type: "single" });
    const paper = paperOut({
      items: [{ questionId: "q1", sectionId: "stale-section", score: 5, inBank: true, question: q1 }],
    });
    const state = paperReducer(emptyDraft(), { type: "hydrate", paper });
    expect(state.items).toEqual([{ questionId: "q1", sectionId: "objective", score: 5 }]);
  });

  it("scoreSequence 缺省（生成类型可选）时落回 []", () => {
    const paper = paperOut();
    const state = paperReducer(emptyDraft(), { type: "hydrate", paper });
    expect(state.settings.sections.every((s) => Array.isArray(s.scoreSequence) && s.scoreSequence.length === 0)).toBe(true);
  });
});

// ---- selectQuestion ---------------------------------------------------------

describe("selectQuestion", () => {
  it("不改指纹", () => {
    const state = emptyDraft();
    const before = paperFingerprint(state);
    const selected = paperReducer(state, { type: "selectQuestion", id: "q1" });
    expect(selected.selectedQuestionId).toBe("q1");
    expect(paperFingerprint(selected)).toBe(before);
  });
});

// ---- toWriteBody -------------------------------------------------------------

describe("toWriteBody", () => {
  it("转成 PaperWriteIn 形状（不含 questions/selectedQuestionId/paperId/folderId）", () => {
    const q1 = makeQuestion({ id: "q1", type: "single" });
    const state = paperReducer(emptyDraft(), { type: "addQuestions", questions: [q1] });
    const body = toWriteBody(state);
    expect(body).toEqual({
      title: "期中练习",
      subtitle: "",
      settings: CLASSROOM_QUIZ_SETTINGS,
      items: [{ questionId: "q1", sectionId: "objective", score: 5 }],
    });
  });
});

// ---- paperFingerprint / deriveSaveStatus ------------------------------------

describe("paperFingerprint / deriveSaveStatus", () => {
  it("新卷无题 → idle", () => {
    const state = emptyDraft();
    const status = deriveSaveStatus({
      fingerprint: paperFingerprint(state),
      savedFingerprint: null,
      hasItems: state.items.length > 0,
      saving: false,
      failed: false,
    });
    expect(status).toBe("idle");
  });

  it("新卷有题 → dirty", () => {
    const q1 = makeQuestion({ id: "q1", type: "single" });
    const state = paperReducer(emptyDraft(), { type: "addQuestions", questions: [q1] });
    const status = deriveSaveStatus({
      fingerprint: paperFingerprint(state),
      savedFingerprint: null,
      hasItems: state.items.length > 0,
      saving: false,
      failed: false,
    });
    expect(status).toBe("dirty");
  });

  it("保存成功后 savedFingerprint = fingerprint → saved", () => {
    const q1 = makeQuestion({ id: "q1", type: "single" });
    const state = paperReducer(emptyDraft(), { type: "addQuestions", questions: [q1] });
    const fingerprint = paperFingerprint(state);
    const status = deriveSaveStatus({
      fingerprint,
      savedFingerprint: fingerprint,
      hasItems: true,
      saving: false,
      failed: false,
    });
    expect(status).toBe("saved");
  });

  it("再改一次 → dirty", () => {
    const q1 = makeQuestion({ id: "q1", type: "single" });
    let state = paperReducer(emptyDraft(), { type: "addQuestions", questions: [q1] });
    const savedFingerprint = paperFingerprint(state);
    state = paperReducer(state, { type: "setTitle", value: "期末练习" });
    const status = deriveSaveStatus({
      fingerprint: paperFingerprint(state),
      savedFingerprint,
      hasItems: true,
      saving: false,
      failed: false,
    });
    expect(status).toBe("dirty");
  });

  it("改回原值 → saved", () => {
    const q1 = makeQuestion({ id: "q1", type: "single" });
    let state = paperReducer(emptyDraft(), { type: "addQuestions", questions: [q1] });
    const savedFingerprint = paperFingerprint(state);
    state = paperReducer(state, { type: "setTitle", value: "期末练习" });
    state = paperReducer(state, { type: "setTitle", value: "期中练习" }); // 改回原标题
    const status = deriveSaveStatus({
      fingerprint: paperFingerprint(state),
      savedFingerprint,
      hasItems: true,
      saving: false,
      failed: false,
    });
    expect(status).toBe("saved");
  });

  it("请求中 → saving", () => {
    const status = deriveSaveStatus({
      fingerprint: "a",
      savedFingerprint: null,
      hasItems: true,
      saving: true,
      failed: false,
    });
    expect(status).toBe("saving");
  });

  it("失败 → error", () => {
    const status = deriveSaveStatus({
      fingerprint: "a",
      savedFingerprint: null,
      hasItems: true,
      saving: false,
      failed: true,
    });
    expect(status).toBe("error");
  });

  it("只改选中题 → 仍 saved（选中状态不进指纹）", () => {
    const q1 = makeQuestion({ id: "q1", type: "single" });
    let state = paperReducer(emptyDraft(), { type: "addQuestions", questions: [q1] });
    const savedFingerprint = paperFingerprint(state);
    state = paperReducer(state, { type: "selectQuestion", id: "q1" });
    const status = deriveSaveStatus({
      fingerprint: paperFingerprint(state),
      savedFingerprint,
      hasItems: true,
      saving: false,
      failed: false,
    });
    expect(status).toBe("saved");
  });
});

// ---- 阶段 14 D3：预设版本 -------------------------------------------------

/** 课堂测试 v2 / 日常作业 v2：换了名字、注意事项和板块，方便断言取的是哪一版。 */
function v2(key: "classroom_quiz" | "daily_homework", status = "published"): FetchedPreset {
  const { key: _key, ...definition } = presetByKey(key);
  void _key;
  return {
    key,
    version: 2,
    status,
    definition: {
      ...definition,
      name: `${key} v2`,
      notice: `${key} v2 注意事项`,
      sections: [{ id: "only", title: "唯一板块", acceptedTypes: ["single", "answer"], defaultScore: 3, scoreSequence: [] }],
    },
  };
}

function savedPaper(presetVersion: number | undefined): Paper {
  return {
    id: "p-1",
    folderId: null,
    title: "卷",
    subtitle: "",
    settings: { ...CLASSROOM_QUIZ_SETTINGS, presetVersion },
    items: [],
    totalScore: 0,
    createdAt: "2026-01-01T00:00:00Z",
    updatedAt: "2026-01-01T00:00:00Z",
  };
}

describe("presetVersion", () => {
  it("hydrate：服务端没给版本 = 1；给了原样带上；toWriteBody 写回", () => {
    const legacy = paperReducer(emptyDraft(), { type: "hydrate", paper: savedPaper(undefined) });
    expect(legacy.settings.presetVersion).toBe(1);
    expect(toWriteBody(legacy).settings.presetVersion).toBe(1);
    const v3 = paperReducer(emptyDraft(), { type: "hydrate", paper: savedPaper(3) });
    expect(v3.settings.presetVersion).toBe(3);
    expect(toWriteBody(v3).settings.presetVersion).toBe(3);
  });

  it("hydrate 保留已经拉到的预设缓存", () => {
    const presets = [v2("classroom_quiz")];
    const state = paperReducer(emptyDraft({ presets }), { type: "hydrate", paper: savedPaper(1) });
    expect(state.presets).toBe(presets);
  });

  it("setPreset：换预设 = 该键最新已发布版本；没有更新版本 = 1", () => {
    const presets = [v2("daily_homework")];
    const withPresets = paperReducer(emptyDraft(), { type: "setPresets", presets });
    const picked = paperReducer(withPresets, { type: "setPreset", value: "daily_homework" });
    expect(picked.settings.presetKey).toBe("daily_homework");
    expect(picked.settings.presetVersion).toBe(2);
    expect(picked.settings.notice).toBe("daily_homework v2 注意事项");

    const noUpdate = paperReducer(withPresets, { type: "setPreset", value: "classroom_quiz" });
    expect(noUpdate.settings.presetVersion).toBe(1);
  });

  it("setPreset：已停用 / 草稿版本不会被选为最新", () => {
    const state = paperReducer(emptyDraft(), { type: "setPresets", presets: [v2("daily_homework", "retired")] });
    expect(paperReducer(state, { type: "setPreset", value: "daily_homework" }).settings.presetVersion).toBe(1);
  });

  it("resetSectionsToPreset 按本卷记录的版本重置板块（旧卷仍是 v1，v2 卷用 v2）", () => {
    const presets = [v2("classroom_quiz")];
    const onV1 = paperReducer(emptyDraft({ presets }), { type: "resetSectionsToPreset" });
    expect(onV1.settings.sections.map((section) => section.id)).toEqual(["objective", "subjective"]);
    const onV2 = paperReducer(emptyDraft({ presets, settings: { ...CLASSROOM_QUIZ_SETTINGS, presetVersion: 2 } }), {
      type: "resetSectionsToPreset",
    });
    expect(onV2.settings.sections.map((section) => section.id)).toEqual(["only"]);
  });

  it("setPresets：没动过的新卷就地换成最新版（版本、板块、注意事项）", () => {
    const fresh = emptyDraft({ settings: newPaperSettings("数学", "middle", "classroom_quiz") });
    const state = paperReducer(fresh, { type: "setPresets", presets: [v2("classroom_quiz")] });
    expect(state.settings.presetVersion).toBe(2);
    expect(state.settings.sections.map((section) => section.id)).toEqual(["only"]);
    expect(state.settings.notice).toBe("classroom_quiz v2 注意事项");
  });

  it("setPresets：已经有题 / 改过设置 / 已保存的卷不动，只更新缓存", () => {
    const presets = [v2("classroom_quiz")];
    const withItem = paperReducer(emptyDraft(), { type: "addQuestions", questions: [makeQuestion({ id: "q1" })] });
    expect(paperReducer(withItem, { type: "setPresets", presets }).settings).toBe(withItem.settings);

    const edited = paperReducer(emptyDraft(), { type: "setNotice", value: "我改过" });
    const afterEdit = paperReducer(edited, { type: "setPresets", presets });
    expect(afterEdit.settings).toBe(edited.settings);
    expect(afterEdit.presets).toBe(presets);

    const saved = emptyDraft({ paperId: "p-1" });
    expect(paperReducer(saved, { type: "setPresets", presets }).settings).toBe(saved.settings);
  });

  it("applyTemplate：同一个预设键沿用本卷版本，换键取新键最新版本", () => {
    const presets = [v2("daily_homework")];
    const base = emptyDraft({ presets, settings: { ...CLASSROOM_QUIZ_SETTINGS, presetVersion: 5 } });
    const template = (presetKey: PaperTemplate["presetKey"]): PaperTemplate => ({
      id: "t",
      name: "模板",
      subject: "数学",
      stage: "middle",
      presetKey,
      adjustables: { columns: 1, showCandidateInfo: true, notice: "", sections: CLASSROOM_QUIZ_SETTINGS.sections },
      createdAt: "2026-01-01T00:00:00Z",
      updatedAt: "2026-01-01T00:00:00Z",
    });
    expect(paperReducer(base, { type: "applyTemplate", template: template("classroom_quiz") }).settings.presetVersion).toBe(5);
    expect(paperReducer(base, { type: "applyTemplate", template: template("daily_homework") }).settings.presetVersion).toBe(2);
  });
});
