// @vitest-environment happy-dom
/**
 * `LooseImagePanel`（docs/rebuild/10e §四.1、§八.2.2，决策 31/32 修订/37）的交互契约：
 *
 * 1. 勾选清单按传入顺序列出（本节从「上一题」起到「下一题」之后第 3 题），候选带关系、`suggested` 标「推荐」；
 *    预勾的是传进来的 `initialSelection`（容器给「下一题 + 再下一题」）。
 * 2. 主按钮「绑定到所选 N 题」按卷面顺序提交；≥ 2 题写明「按共用材料保存，组卷时这张图只印一次」；跨节时拦住。
 * 3. 「其他题…」搜到的题是**加进**勾选，不是立即绑定；加进来的题留在清单里。
 * 4. 「设为已有共用材料的图」只在本节有材料时出现；「忽略（不是题目内容）」。
 * 5. 已绑定：预勾当前所属的题、主按钮「修改绑定」（勾选没变时禁用，→ onRebind）、「解除绑定」；已忽略只有「撤销忽略」。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";

import { LooseImagePanel, type LooseImagePanelProps } from "./LooseImagePanel";
import type { LooseImageChoice, ReviewLooseImage, ReviewMaterial, ReviewQuestion, ReviewSection } from "./reviewMachine";

const SECTION: ReviewSection = {
  id: "s-2",
  label: "二、阅读理解",
  subject: "语文",
  ordinal: 1,
  isQuestionSection: true,
  pageFrom: 12,
  pageTo: 14,
  missingNumbers: [],
  subjectNeedsReview: false,
};

function question(id: string, number: string, stem = `第 ${number} 题的题干`, sectionId = SECTION.id): ReviewQuestion {
  return {
    id,
    sectionId,
    number,
    type: "single",
    stem,
    options: null,
    answer: "",
    answerSource: null,
    answerStatus: "present",
    analysis: "",
    score: 3,
    page: 12,
    bbox: { x: 8, y: 8, width: 84, height: 20 },
    regions: [],
    answerRegions: [],
    assets: [],
    tags: [],
    aiTagNames: [],
    tagSuggestions: [],
    materialId: null,
    materialOrder: null,
    status: "pending",
    needsHumanReview: false,
    confidence: 0.9,
    consistency: "both_agree",
    fieldDiffs: [],
    sources: [],
    merge: null,
    mergeTarget: null,
    mergeOptOut: false,
  };
}

const Q9 = question("q-9", "9", "下列说法正确的是");
const Q10 = question("q-10", "10", "根据文段，作者的态度是");
const Q11 = question("q-11", "11", "文中划线句的作用");
const Q12 = question("q-12", "12");
const Q13 = question("q-13", "13");
const Q14 = question("q-14", "14");
const Q15 = question("q-15", "15", "作文");
const OTHER = question("q-3", "3", "别节的题", "s-1");

const IMAGE: ReviewLooseImage = {
  id: "li-12",
  pageNumber: 12,
  bbox: { x: 15, y: 46.4, width: 69, height: 4.5 },
  status: "pending",
  reason: "after_answer",
  candidates: [
    { questionId: "q-11", sectionId: "s-2", number: "11", relation: "after", suggested: true },
    { questionId: "q-10", sectionId: "s-2", number: "10", relation: "before", suggested: false },
  ],
  boundQuestionId: null,
  boundMaterialId: null,
  boundAssetId: null,
};

const CHOICES: LooseImageChoice[] = [
  { question: Q10, relation: "before", suggested: false },
  { question: Q11, relation: "after", suggested: true },
  { question: Q12, relation: null, suggested: false },
  { question: Q13, relation: null, suggested: false },
  { question: Q14, relation: null, suggested: false },
];

const MATERIAL: ReviewMaterial = {
  id: "m-1",
  sectionId: "s-2",
  ordinal: 0,
  content: "阅读下面的文言文，完成 13～14 题。",
  pageNumber: 13,
  regions: [],
  origin: "leading",
  questionIds: ["q-13", "q-14"],
  assets: [],
};

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => {
    root.unmount();
  });
  container.remove();
});

function props(over: Partial<LooseImagePanelProps> = {}): LooseImagePanelProps {
  return {
    image: IMAGE,
    pageImageUrl: null,
    choices: CHOICES,
    initialSelection: ["q-11", "q-12"],
    questions: [
      { question: OTHER, sectionLabel: "一、选择题" },
      ...[Q9, Q10, Q11, Q12, Q13, Q14, Q15].map((item) => ({ question: item, sectionLabel: SECTION.label })),
    ],
    section: SECTION,
    sectionMaterials: [MATERIAL],
    boundLabel: null,
    onBind: vi.fn(),
    onRebind: vi.fn(),
    onIgnore: vi.fn(),
    onUnbind: vi.fn(),
    onClose: vi.fn(),
    ...over,
  };
}

async function render(value: LooseImagePanelProps) {
  await act(async () => {
    root.render(createElement(LooseImagePanel, value));
  });
}

function element<T extends HTMLElement = HTMLElement>(selector: string): T {
  const found = container.querySelector<T>(selector);
  if (!found) throw new Error(`找不到元素：${selector}`);
  return found;
}

async function click(selector: string) {
  const target = element(selector);
  await act(async () => {
    target.click();
  });
}

const checkbox = (id: string) => element<HTMLInputElement>(`[data-loose-choice="${id}"]`);
const checkedIds = () =>
  Array.from(container.querySelectorAll<HTMLInputElement>("[data-loose-choice]"))
    .filter((input) => input.checked)
    .map((input) => input.dataset.looseChoice);

const setInput = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;

async function search(text: string) {
  const input = element<HTMLInputElement>('input[aria-label="搜索题目"]');
  await act(async () => {
    setInput.call(input, text);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

describe("LooseImagePanel · 待绑定", () => {
  it("勾选清单：按传入顺序、候选带关系与「推荐」，预勾「下一题 + 再下一题」；主按钮「绑定到所选 2 题」并写明按共用材料保存", async () => {
    const value = props();
    await render(value);
    expect(element("h2").textContent).toBe("第 12 页的一张图");
    const rows = Array.from(container.querySelectorAll<HTMLElement>(".loose-choices label"));
    expect(rows.map((row) => row.querySelector("b")!.textContent)).toEqual([
      "第 10 题",
      "第 11 题",
      "第 12 题",
      "第 13 题",
      "第 14 题",
    ]);
    expect(rows[0]!.textContent).toContain("（上一题）");
    expect(rows[1]!.textContent).toContain("（下一题）");
    expect(rows[1]!.querySelector("[data-loose-suggested]")!.textContent).toBe("推荐");
    expect(rows[0]!.querySelector("[data-loose-suggested]")).toBeNull();
    expect(checkedIds()).toEqual(["q-11", "q-12"]);
    expect(element("[data-loose-bind-selected]").textContent).toContain("绑定到所选 2 题");
    expect(element("[data-loose-material-note]").textContent).toBe("按共用材料保存，组卷时这张图只印一次");

    await click("[data-loose-bind-selected]");
    expect(value.onBind).toHaveBeenCalledWith({ kind: "questions", questionIds: ["q-11", "q-12"] });
    expect(value.onRebind).not.toHaveBeenCalled();
  });

  it("改勾选：只勾 1 题时没有共用材料的说明；提交按卷面顺序（不按勾选先后）；一题都不勾时按钮禁用", async () => {
    const value = props();
    await render(value);
    await click('[data-loose-choice="q-12"]');
    expect(element("[data-loose-bind-selected]").textContent).toContain("绑定到所选 1 题");
    expect(container.querySelector("[data-loose-material-note]")).toBeNull();

    await click('[data-loose-choice="q-10"]');
    await click("[data-loose-bind-selected]");
    expect(value.onBind).toHaveBeenLastCalledWith({ kind: "questions", questionIds: ["q-10", "q-11"] });

    await click('[data-loose-choice="q-10"]');
    await click('[data-loose-choice="q-11"]');
    expect(element<HTMLButtonElement>("[data-loose-bind-selected]").disabled).toBe(true);
  });

  it("「其他题…」搜到的题是加进勾选（再点取消），不是立即绑定；加进来的题留在清单里", async () => {
    const value = props();
    await render(value);
    expect(container.querySelector('input[aria-label="搜索题目"]')).toBeNull();
    await click("[data-loose-other]");
    expect(container.querySelectorAll("[data-loose-search-result]")).toHaveLength(8);
    await search("作文");
    expect(
      Array.from(container.querySelectorAll<HTMLElement>("[data-loose-search-result]")).map((item) => item.dataset.looseSearchResult),
    ).toEqual(["q-15"]);
    await click('[data-loose-search-result="q-15"]');
    expect(value.onBind).not.toHaveBeenCalled();
    expect(element('[data-loose-search-result="q-15"]').getAttribute("aria-pressed")).toBe("true");
    expect(element('[data-loose-search-result="q-15"]').textContent).toContain("已勾选");
    // 追加在清单末尾、已勾上。
    expect(checkbox("q-15").checked).toBe(true);
    expect(element("[data-loose-bind-selected]").textContent).toContain("绑定到所选 3 题");

    // 再点一次：取消勾选，但行还在清单里。
    await click('[data-loose-search-result="q-15"]');
    expect(checkbox("q-15").checked).toBe(false);
    await click('[data-loose-choice="q-15"]');
    await click("[data-loose-bind-selected]");
    expect(value.onBind).toHaveBeenCalledWith({ kind: "questions", questionIds: ["q-11", "q-12", "q-15"] });
  });

  it("所选题跨节：拦住（共用材料的成员必须同节），别节的题在清单里标出节名", async () => {
    const value = props();
    await render(value);
    await click("[data-loose-other]");
    await search("别节");
    await click('[data-loose-search-result="q-3"]');
    expect(checkbox("q-3").closest("label")!.textContent).toContain("一、选择题");
    expect(element("[data-loose-cross-section]").textContent).toContain("不在同一节");
    expect(element<HTMLButtonElement>("[data-loose-bind-selected]").disabled).toBe(true);
    expect(container.querySelector("[data-loose-material-note]")).toBeNull();
  });

  it("「设为已有共用材料的图」：本节有材料时才出现，点一则就绑到它；没有材料 / 判断不出节时不出现", async () => {
    const value = props();
    await render(value);
    expect(element("[data-loose-material]").textContent).toContain("设为已有共用材料的图");
    await click("[data-loose-material]");
    await click('[data-loose-bind-material="m-1"]');
    expect(value.onBind).toHaveBeenCalledWith({ kind: "material", materialId: "m-1" });

    await render(props({ sectionMaterials: [] }));
    expect(container.querySelector("[data-loose-material]")).toBeNull();
    await render(props({ section: null }));
    expect(container.querySelector("[data-loose-material]")).toBeNull();
  });

  it("没有相邻的题：清单为空给一句提示；「忽略（不是题目内容）」与「返回题目」", async () => {
    const value = props({ choices: [], initialSelection: [] });
    await render(value);
    expect(container.textContent).toContain("没有相邻的题目");
    expect(element<HTMLButtonElement>("[data-loose-bind-selected]").disabled).toBe(true);
    expect(element("[data-loose-ignore]").textContent).toContain("忽略（不是题目内容）");
    expect(container.querySelector("[data-loose-unbind]")).toBeNull();
    await click("[data-loose-ignore]");
    expect(value.onIgnore).toHaveBeenCalled();
    await click("[data-loose-close]");
    expect(value.onClose).toHaveBeenCalled();
  });

  it("忙时勾选与按钮一律禁用", async () => {
    await render(props({ busy: true }));
    expect(checkbox("q-11").disabled).toBe(true);
    expect(element<HTMLButtonElement>("[data-loose-bind-selected]").disabled).toBe(true);
    expect(element<HTMLButtonElement>("[data-loose-ignore]").disabled).toBe(true);
  });
});

describe("LooseImagePanel · 已绑定 / 已忽略", () => {
  const BOUND: ReviewLooseImage = { ...IMAGE, status: "bound", boundMaterialId: "m-9", boundAssetId: "ma-9" };

  it("已绑定：说明连到哪里、预勾当前所属的题；主按钮「修改绑定」勾选没变时禁用，改了 → onRebind；另有「解除绑定」", async () => {
    const value = props({ image: BOUND, initialSelection: ["q-11", "q-12"], boundLabel: "第 11、12 题" });
    await render(value);
    expect(element("[data-loose-bound-label]").textContent).toBe("这张图已绑定到第 11、12 题（共用材料的图）。");
    expect(checkedIds()).toEqual(["q-11", "q-12"]);
    const primary = element<HTMLButtonElement>("[data-loose-bind-selected]");
    expect(primary.textContent).toContain("修改绑定");
    expect(primary.disabled).toBe(true);
    expect(container.querySelector("[data-loose-ignore]")).toBeNull();

    await click('[data-loose-choice="q-12"]');
    expect(primary.disabled).toBe(false);
    await click("[data-loose-bind-selected]");
    expect(value.onRebind).toHaveBeenCalledWith({ kind: "questions", questionIds: ["q-11"] });
    expect(value.onBind).not.toHaveBeenCalled();

    await click("[data-loose-unbind]");
    expect(value.onUnbind).toHaveBeenCalled();
    expect(element("[data-loose-unbind]").textContent).toContain("解除绑定");
  });

  it("已绑定时当前所属却不在清单里的题也列出来并勾上；「设为已有共用材料的图」走 onRebind，当前那则标「当前」不可点", async () => {
    const other: ReviewMaterial = { ...MATERIAL, id: "m-2", content: "另一则材料", questionIds: ["q-9"] };
    const value = props({
      image: { ...BOUND, boundMaterialId: "m-1" },
      initialSelection: ["q-13", "q-14"],
      boundLabel: "第 13、14 题",
      choices: CHOICES.slice(0, 2),
      sectionMaterials: [MATERIAL, other],
    });
    await render(value);
    expect(Array.from(container.querySelectorAll<HTMLInputElement>("[data-loose-choice]")).map((input) => input.dataset.looseChoice)).toEqual([
      "q-10",
      "q-11",
      "q-13",
      "q-14",
    ]);
    expect(checkedIds()).toEqual(["q-13", "q-14"]);

    await click("[data-loose-material]");
    const current = element<HTMLButtonElement>('[data-loose-bind-material="m-1"]');
    expect(current.disabled).toBe(true);
    expect(current.textContent).toContain("当前");
    await click('[data-loose-bind-material="m-2"]');
    expect(value.onRebind).toHaveBeenCalledWith({ kind: "material", materialId: "m-2" });
    expect(value.onBind).not.toHaveBeenCalled();
  });

  it("已忽略：只有「撤销忽略」（走 unbind），没有清单", async () => {
    const value = props({ image: { ...IMAGE, status: "ignored" } });
    await render(value);
    expect(container.querySelector("[data-loose-choice]")).toBeNull();
    expect(container.querySelector("[data-loose-bind-selected]")).toBeNull();
    expect(element("[data-loose-unbind]").textContent).toContain("撤销忽略");
    await click("[data-loose-unbind]");
    expect(value.onUnbind).toHaveBeenCalled();
  });
});
