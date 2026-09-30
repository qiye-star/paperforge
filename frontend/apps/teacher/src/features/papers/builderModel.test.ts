/**
 * 组卷工作台的纯计算（Task 12）：新卷初始草稿、状态文案、智能补齐提示、分页参考线、单元能否移动。
 */
import { describe, expect, it } from "vitest";

import {
  canMoveItem,
  isNewDraftEdited,
  newPaperDraft,
  pageGuides,
  parseScore,
  saveStatusLabel,
  smartFillMessage,
} from "./builderModel";
import { presetByKey } from "@jianti/domain";

import { makeBankMaterial, makeBankQuestion } from "./paperFixtures";

describe("newPaperDraft", () => {
  it("按教学范围取默认预设、标题「{学段}{学科}练习卷」与副标题「建议用时 90 分钟」", () => {
    const draft = newPaperDraft("数学", "high");
    expect(draft.settings.presetKey).toBe("gaokao_math");
    expect(draft.title).toBe("高中数学练习卷");
    expect(draft.subtitle).toBe("建议用时 90 分钟");
    expect(draft.paperId).toBeNull();
    expect(draft.items).toEqual([]);
  });

  it("其余学科 → 课堂测试", () => {
    expect(newPaperDraft("英语", "middle").settings.presetKey).toBe("classroom_quiz");
    expect(newPaperDraft("英语", "middle").title).toBe("初中英语练习卷");
  });
});

describe("parseScore", () => {
  it("0~100、步长 0.5 才合法；空串 / 越界 / 非 0.5 倍数 → null", () => {
    expect(parseScore("0")).toBe(0);
    expect(parseScore("7.5")).toBe(7.5);
    expect(parseScore("100")).toBe(100);
    for (const bad of ["", "  ", "-1", "100.5", "2.3", "abc"]) expect(parseScore(bad)).toBeNull();
  });
});

describe("saveStatusLabel", () => {
  it("五种状态的文案", () => {
    expect(saveStatusLabel("idle")).toBe("尚未选择题目");
    expect(saveStatusLabel("dirty")).toBe("有未保存修改");
    expect(saveStatusLabel("saving")).toBe("正在保存…");
    expect(saveStatusLabel("saved")).toBe("已保存");
    expect(saveStatusLabel("error")).toBe("保存失败");
  });
});

describe("smartFillMessage", () => {
  it("补满", () => {
    expect(smartFillMessage({ added: 3, shortfall: 0, targetTotal: 100 })).toBe("已补 3 题，总分 100 分");
  });
  it("补了一些但没补满", () => {
    expect(smartFillMessage({ added: 2, shortfall: 12.5, targetTotal: 100 })).toBe(
      "已补 2 题，还差 12.5 分：当前范围内没有更多合适的题",
    );
  });
  it("一题都没补上", () => {
    expect(smartFillMessage({ added: 0, shortfall: 40, targetTotal: 100 })).toBe("当前范围内没有可补的题，还差 40 分");
  });
});

describe("pageGuides", () => {
  // A4 297mm、上下边距各 20mm → 每页内容高 257mm。96dpi：1mm = 96/25.4 px。
  const px = (mm: number) => (mm * 96) / 25.4;
  const style = { pageHeightMm: 297, marginTopMm: 20, marginBottomMm: 20 };

  it("内容不足一页：1 页、没有参考线", () => {
    expect(pageGuides(px(297), style)).toEqual({ pages: 1, guides: [] });
  });

  it("超出一页：第 2 页起每页一条参考线，位置 = 上边距 + (k-1) × 内容高", () => {
    const result = pageGuides(px(20 + 257 * 2 + 30 + 20), style);
    expect(result.pages).toBe(3);
    expect(result.guides.map((guide) => guide.page)).toEqual([2, 3]);
    expect(result.guides[0]!.top).toBeCloseTo(px(20 + 257));
    expect(result.guides[1]!.top).toBeCloseTo(px(20 + 257 * 2));
  });

  it("高度未知（0）时按 1 页", () => {
    expect(pageGuides(0, style)).toEqual({ pages: 1, guides: [] });
  });
});

describe("canMoveItem", () => {
  const questions = {
    a: makeBankQuestion({ id: "a" }),
    b: makeBankQuestion({ id: "b" }),
    m1: makeBankQuestion({ id: "m1", material: makeBankMaterial({ id: "m", memberQuestionIds: ["m1", "m2"] }) }),
    m2: makeBankQuestion({ id: "m2", material: makeBankMaterial({ id: "m", memberQuestionIds: ["m1", "m2"] }) }),
    c: makeBankQuestion({ id: "c", type: "answer" }),
  };
  const items = [
    { questionId: "a", sectionId: "objective", score: 5 },
    { questionId: "m1", sectionId: "objective", score: 5 },
    { questionId: "m2", sectionId: "objective", score: 5 },
    { questionId: "b", sectionId: "objective", score: 5 },
    { questionId: "c", sectionId: "subjective", score: 10 },
  ];

  it("板块首个单元不能上移、末个单元不能下移（跨板块也不动）", () => {
    expect(canMoveItem(items, questions, "a", -1)).toBe(false);
    expect(canMoveItem(items, questions, "a", 1)).toBe(true);
    expect(canMoveItem(items, questions, "b", 1)).toBe(false);
    expect(canMoveItem(items, questions, "c", -1)).toBe(false);
    expect(canMoveItem(items, questions, "c", 1)).toBe(false);
  });

  it("材料组按整组判断", () => {
    expect(canMoveItem(items, questions, "m2", -1)).toBe(true);
    expect(canMoveItem(items, questions, "m1", 1)).toBe(true);
  });
});

describe("newPaperDraft：预设版本（阶段 14 D3）", () => {
  const { key, ...definition } = presetByKey("zhongkao_math");
  const v2 = { key, version: 2, status: "published", definition: { ...definition, notice: "v2 须知" } };

  it("没拉到预设：内置 v1，presetVersion = 1", () => {
    expect(newPaperDraft("数学", "middle").settings.presetVersion).toBe(1);
  });

  it("拉到了：默认预设键的最新已发布版本，presets 一并留在草稿里", () => {
    const draft = newPaperDraft("数学", "middle", [v2]);
    expect(draft.settings.presetVersion).toBe(2);
    expect(draft.settings.notice).toBe("v2 须知");
    expect(draft.presets).toEqual([v2]);
  });
});

describe("isNewDraftEdited", () => {
  it("刚建出来 = 没动过；预设晚到后就地换成新版仍然算没动过", () => {
    const initial = newPaperDraft("数学", "middle");
    expect(isNewDraftEdited(initial, initial)).toBe(false);
    const { key, ...definition } = presetByKey("zhongkao_math");
    const adopted = newPaperDraft("数学", "middle", [{ key, version: 2, definition: { ...definition, notice: "v2" } }]);
    expect(isNewDraftEdited(adopted, initial)).toBe(false);
  });

  it("有题、改了标题或设置都算动过", () => {
    const initial = newPaperDraft("数学", "middle");
    expect(isNewDraftEdited({ ...initial, title: "别的" }, initial)).toBe(true);
    expect(isNewDraftEdited({ ...initial, items: [{ questionId: "q", sectionId: "choice", score: 4 }] }, initial)).toBe(true);
    expect(isNewDraftEdited({ ...initial, settings: { ...initial.settings, notice: "改" } }, initial)).toBe(true);
  });
});
