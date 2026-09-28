// @vitest-environment happy-dom
/**
 * `AssetGallery` 的角色/分组契约（docs/plan/10 §3.7、docs/rebuild/10 §2.4d、验收 29~33）。
 *
 * 四条，与组件文件头的四条规则一一对应：
 *
 * 1. **切 `option` 自动分配下一个未占用字母**——组件派发的 `PATCH_ASSET_ROLE` **不带**
 *    `optionKey`，字母由 reducer 的 `nextOptionKey` 分配。所以这里既断言派发的**形状**
 *    （载荷里没有 `optionKey`），又把这条动作真的喂给 `reviewReducer` 跑一遍，确认落到
 *    `B`（`A` 已被占用）。只断言 mock 形状会漏掉"reducer 其实没实现"的情况。
 * 2. **「重建」按 `bbox.y` 升序一次分配 `A,B,C…`**——数组顺序刻意不是 y 顺序，且断言
 *    `dispatch` **只被调用一次**（三个勾选框不派发，只有 rebuild 那一下派发 `ASSIGN_OPTION_LETTERS`
 *    一条）。
 * 3. **`answer` 资产绝不因成组操作被重分类**——`answer` 卡片上没有勾选框（`asset-pick-locked`），
 *    重建跑完后它的 `role` 仍是 `answer`。
 * 4. **同一字母不能绑两张**（验收 31）——绑字母下拉把别的选项图已占用的字母禁用。
 *
 * 每张图标来源（§2.4d）也在用例里钉一条。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { domMax } from "motion/react";
import { UiProviders } from "@jianti/ui";
import { flushMotion, keyOn, openSelect, pickOption } from "@jianti/ui/test-utils";

import { AssetGallery } from "./AssetGallery";
import {
  createEmptyReviewState,
  reviewReducer,
  type ReviewAction,
  type ReviewAsset,
  type ReviewDocument,
  type ReviewLooseImage,
  type ReviewQuestion,
  type ReviewState,
} from "./reviewMachine";

const REGION = { x: 8, y: 8, width: 84, height: 36 };

const DOC: ReviewDocument = {
  id: "doc-1",
  name: "2020年数学.pdf",
  mimeType: "application/pdf",
  pageCount: 2,
  status: "reviewing",
  contentKind: "with_answers",
  error: null,
  grade: "高三",
  subject: "数学",
  sourceExamType: null,
  sourceRegion: null,
  sourceSchool: null,
  sourceTextbook: null,
  sourceYear: 2020,
};

/** 客户端投影的资产（`AssetGallery` 只吃投影，wire → 投影的映射在 reducer 测试里）。 */
function asset(over: Partial<ReviewAsset> & { id: string; bbox: ReviewAsset["bbox"] }): ReviewAsset {
  return {
    role: "question",
    optionKey: null,
    kind: "figure",
    source: "pdf_xobject",
    label: "",
    pageId: "p-1",
    page: 1,
    url: null,
    nativeWidth: null,
    nativeHeight: null,
    position: 0,
    cropKey: null,
    createdAt: "2026-01-01T00:00:00Z",
    ...over,
  };
}

function makeQuestion(assets: ReviewAsset[], over: Partial<ReviewQuestion> = {}): ReviewQuestion {
  return {
    id: "q-1",
    sectionId: "s-1",
    number: "1",
    type: "single",
    stem: "设 $x>0$，求函数的最小值。",
    options: [
      { key: "A", content: "1" },
      { key: "B", content: "2" },
    ],
    answer: "A",
    answerSource: null,
    answerStatus: "present",
    analysis: "",
    score: 5,
    page: 1,
    bbox: REGION,
    regions: [{ id: "r-1", pageId: "p-1", pageNumber: 1, bbox: REGION, position: 0, source: "manual" }],
    answerRegions: [],
    assets,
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
    ...over,
  };
}

/** 只放这一道题的最小 state——给 reducer 锚点用，走的是真实 `reviewReducer`。 */
function stateWith(question: ReviewQuestion): ReviewState {
  return {
    ...createEmptyReviewState(DOC),
    questions: { [question.id]: question },
    questionOrder: [question.id],
    selectedQuestionId: question.id,
  };
}

/** 从 mock 里取第 n 条派发动作。 */
function actionAt(dispatch: ReturnType<typeof vi.fn>, index = 0): ReviewAction {
  return dispatch.mock.calls[index]![0] as ReviewAction;
}

/** 把一个动作喂给真实 reducer，返回该题跑完后的资产表（按 id 取）。 */
function reduceAssets(question: ReviewQuestion, action: ReviewAction): Map<string, ReviewAsset> {
  const next = reviewReducer(stateWith(question), action);
  const assets = next.questions[question.id]!.assets;
  return new Map(assets.map((item) => [item.id, item]));
}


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
  vi.clearAllMocks();
});

async function mount(question: ReviewQuestion, dispatch: (action: ReviewAction) => void = vi.fn()) {
  await act(async () => {
    root.render(
      createElement(UiProviders, {
        motionFeatures: domMax,
        children: createElement(AssetGallery, { question, selectedAssetId: null, dispatch }),
      }),
    );
  });
}

/** 点某张卡上的勾选框（局部 UI 状态，不派发任何动作）。 */
async function pick(assetId: string) {
  const box = container.querySelector<HTMLInputElement>(
    `[data-asset-id="${assetId}"] [data-asset-pick]`,
  )!;
  await act(async () => {
    box.click();
  });
}

/** 某张卡上的下拉（09c：共用 Select；`data-asset-*-select` 钩子挂在它的按钮上）。 */
function cardSelect(assetId: string, name: "图片用途" | "绑定选项字母"): HTMLButtonElement {
  const hook = name === "图片用途" ? "data-asset-role-select" : "data-asset-option-select";
  return container.querySelector<HTMLButtonElement>(`[data-asset-id="${assetId}"] [${hook}]`)!;
}

/** 用途的选项文字（原来按值 `role` 选，现在按选项文字选）。 */
const ROLE_TEXT: Record<string, string> = { question: "题干图", option: "选项图", answer: "解析图（不进学生卷）" };

/** 改某张卡的角色下拉。 */
async function changeRole(assetId: string, role: string) {
  await pickOption(cardSelect(assetId, "图片用途"), ROLE_TEXT[role] ?? role);
}

describe("AssetGallery", () => {
  it("切 option 不传 optionKey，由 reducer 分配下一个未占用字母（B，因 A 已占用）", async () => {
    const question = makeQuestion([
      asset({ id: "a-stem", bbox: { x: 8, y: 10, width: 60, height: 20 } }),
      asset({
        id: "a-optA",
        role: "option",
        optionKey: "A",
        bbox: { x: 8, y: 40, width: 60, height: 20 },
      }),
    ]);
    const dispatch = vi.fn();
    await mount(question, dispatch);

    await changeRole("a-stem", "option");

    // 形状：载荷里**没有** optionKey——分配字母是 reducer 的事。
    expect(dispatch).toHaveBeenCalledTimes(1);
    expect(actionAt(dispatch)).toEqual({
      type: "PATCH_ASSET_ROLE",
      questionId: "q-1",
      assetId: "a-stem",
      role: "option",
    });
    expect(actionAt(dispatch)).not.toHaveProperty("optionKey");

    // 真跑一遍 reducer：A 被占，a-stem 拿到 B。
    const after = reduceAssets(question, actionAt(dispatch));
    expect(after.get("a-stem")).toMatchObject({ role: "option", optionKey: "B" });
    expect(after.get("a-optA")).toMatchObject({ role: "option", optionKey: "A" });
  });

  it("显式绑字母时带上 optionKey", async () => {
    const question = makeQuestion([
      asset({
        id: "a-optA",
        role: "option",
        optionKey: "A",
        bbox: { x: 8, y: 20, width: 60, height: 20 },
      }),
    ]);
    const dispatch = vi.fn();
    await mount(question, dispatch);

    await pickOption(cardSelect("a-optA", "绑定选项字母"), "C");

    expect(actionAt(dispatch)).toEqual({
      type: "PATCH_ASSET_ROLE",
      questionId: "q-1",
      assetId: "a-optA",
      role: "option",
      optionKey: "C",
    });
  });

  it("重建：按 bbox.y 升序一次分配 A,B,C…，answer 资产纹丝不动（一条动作、一次派发）", async () => {
    // 数组顺序刻意不是 y 顺序——若组件自己排了一遍几何顺序就会露馅。y：a-p2=20 < a-p3=40 < a-p1=60。
    const question = makeQuestion([
      asset({ id: "a-p1", bbox: { x: 8, y: 60, width: 60, height: 20 } }),
      asset({ id: "a-p2", bbox: { x: 8, y: 20, width: 60, height: 20 } }),
      asset({ id: "a-p3", bbox: { x: 8, y: 40, width: 60, height: 20 } }),
      asset({ id: "a-ans", role: "answer", bbox: { x: 8, y: 30, width: 60, height: 20 } }),
    ]);
    const dispatch = vi.fn();
    await mount(question, dispatch);

    await pick("a-p1");
    await pick("a-p2");
    await pick("a-p3");
    // 三下勾选只动局部 UI 状态，一条动作都没派发。
    expect(dispatch).not.toHaveBeenCalled();

    await act(async () => {
      container.querySelector<HTMLButtonElement>("[data-asset-rebuild]")!.click();
    });

    // 一条 ASSIGN_OPTION_LETTERS，assetIds 就是选中的那三个（顺序＝资产表顺序，不重排）。
    expect(dispatch).toHaveBeenCalledTimes(1);
    expect(actionAt(dispatch)).toEqual({
      type: "ASSIGN_OPTION_LETTERS",
      questionId: "q-1",
      assetIds: ["a-p1", "a-p2", "a-p3"],
    });

    const after = reduceAssets(question, actionAt(dispatch));
    // 视觉自上而下：y 小的拿 A。
    expect(after.get("a-p2")).toMatchObject({ role: "option", optionKey: "A" });
    expect(after.get("a-p3")).toMatchObject({ role: "option", optionKey: "B" });
    expect(after.get("a-p1")).toMatchObject({ role: "option", optionKey: "C" });
    // 不变量：answer 资产不是任何成组操作的副作用——角色没被改，也没被塞进字母表。
    expect(after.get("a-ans")).toMatchObject({ role: "answer", optionKey: null });
  });

  it("answer 资产没有勾选框，只给一句「不参与重建」", async () => {
    const question = makeQuestion([
      asset({ id: "a-stem", bbox: { x: 8, y: 10, width: 60, height: 20 } }),
      asset({ id: "a-ans", role: "answer", bbox: { x: 8, y: 30, width: 60, height: 20 } }),
    ]);
    await mount(question);

    expect(container.querySelector('[data-asset-id="a-ans"] [data-asset-pick]')).toBeNull();
    expect(
      container.querySelector('[data-asset-id="a-ans"] .asset-pick-locked')!.textContent,
    ).toContain("解析图不参与重建");
    // 非 answer 的卡片有勾选框。
    expect(container.querySelector('[data-asset-id="a-stem"] [data-asset-pick]')).not.toBeNull();
  });

  it("打散：派发 UNGROUP_ASSET；reducer 后角色回 question、optionKey 清空", async () => {
    const question = makeQuestion([
      asset({
        id: "a-optA",
        role: "option",
        optionKey: "A",
        bbox: { x: 8, y: 20, width: 60, height: 20 },
      }),
    ]);
    const dispatch = vi.fn();
    await mount(question, dispatch);

    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-asset-id="a-optA"] [data-asset-ungroup]')!.click();
    });

    expect(actionAt(dispatch)).toEqual({
      type: "UNGROUP_ASSET",
      questionId: "q-1",
      assetId: "a-optA",
    });

    const after = reduceAssets(question, actionAt(dispatch));
    expect(after.get("a-optA")).toMatchObject({ role: "question", optionKey: null });
  });

  it("删除：派发 REMOVE_ASSET", async () => {
    const question = makeQuestion([asset({ id: "a-stem", bbox: REGION })]);
    const dispatch = vi.fn();
    await mount(question, dispatch);

    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-asset-id="a-stem"] [data-asset-remove]')!.click();
    });

    expect(actionAt(dispatch)).toEqual({
      type: "REMOVE_ASSET",
      questionId: "q-1",
      assetId: "a-stem",
    });
  });

  it("每张图标明来源；同一字母不能绑两张（别人的字母被禁用）", async () => {
    const question = makeQuestion([
      asset({
        id: "a-x",
        role: "option",
        optionKey: "A",
        source: "pdf_xobject",
        bbox: { x: 8, y: 20, width: 60, height: 20 },
      }),
      asset({
        id: "a-y",
        role: "option",
        optionKey: "B",
        source: "rendered_crop",
        bbox: { x: 8, y: 50, width: 60, height: 20 },
      }),
    ]);
    await mount(question);

    expect(container.querySelector('[data-asset-id="a-x"]')!.getAttribute("data-asset-source")).toBe(
      "pdf_xobject",
    );
    expect(container.querySelector('[data-asset-id="a-y"]')!.getAttribute("data-asset-source")).toBe(
      "rendered_crop",
    );
    expect(container.querySelector('[data-asset-id="a-x"] .asset-card-meta')!.textContent).toContain(
      "pdf_xobject · PDF 直提",
    );
    expect(container.querySelector('[data-asset-id="a-y"] .asset-card-meta')!.textContent).toContain(
      "rendered_crop · 渲染裁剪",
    );

    // a-y 绑字母的下拉：A 已被 a-x 占用 → 禁用；B 是它自己 → 可选。
    const list = await openSelect(cardSelect("a-y", "绑定选项字母"));
    const options = Array.from(list.querySelectorAll<HTMLElement>('[role="option"]'));
    const byLetter = new Map(
      options.map((option) => [(option.querySelector(".ui-select-label")!.textContent ?? "").slice(0, 1), option]),
    );
    expect(byLetter.get("A")!.getAttribute("aria-disabled")).toBe("true");
    expect(byLetter.get("A")!.textContent).toContain("已占用");
    expect(byLetter.get("B")!.hasAttribute("aria-disabled")).toBe(false);
    await keyOn(document.activeElement ?? list, "Escape");
    await flushMotion();
  });

  it("重建按钮的禁用矩阵：0/1 张（不足 2）与 9 张（超过 8）禁用，2 张放行", async () => {
    // 9 张资产，才能在一次挂载里同时走到下界与上界两条禁用分支。
    const question = makeQuestion(
      Array.from({ length: 9 }, (_, index) =>
        asset({ id: `a-${index + 1}`, bbox: { x: 8, y: 10 + index * 10, width: 60, height: 8 } }),
      ),
    );
    await mount(question);

    const rebuild = container.querySelector<HTMLButtonElement>("[data-asset-rebuild]")!;
    expect(rebuild.disabled).toBe(true); // 一张都没选

    await pick("a-1");
    expect(rebuild.disabled).toBe(true); // 只选了一张（低于下限 2）

    await pick("a-2");
    expect(rebuild.disabled).toBe(false); // 两张 → 可重建

    for (const id of ["a-3", "a-4", "a-5", "a-6", "a-7", "a-8", "a-9"]) {
      await pick(id);
    }
    expect(rebuild.disabled).toBe(true); // 九张，超过上限 8
  });

  it("重建成功后清空勾选：按钮回到禁用，勾选框全部取消", async () => {
    const question = makeQuestion([
      asset({ id: "a-1", bbox: { x: 8, y: 10, width: 60, height: 20 } }),
      asset({ id: "a-2", bbox: { x: 8, y: 40, width: 60, height: 20 } }),
    ]);
    const dispatch = vi.fn();
    await mount(question, dispatch);

    await pick("a-1");
    await pick("a-2");
    const rebuild = container.querySelector<HTMLButtonElement>("[data-asset-rebuild]")!;
    expect(rebuild.disabled).toBe(false);

    await act(async () => {
      rebuild.click();
    });

    // 派发了一条重建，且本地勾选被清空——按钮立刻回到禁用，不会被误点第二下。
    expect(dispatch).toHaveBeenCalledTimes(1);
    expect(container.querySelector<HTMLButtonElement>("[data-asset-rebuild]")!.disabled).toBe(true);
    const boxes = Array.from(container.querySelectorAll<HTMLInputElement>("[data-asset-pick]"));
    expect(boxes).toHaveLength(2);
    expect(boxes.every((box) => !box.checked)).toBe(true);
  });

  it("空题目：给出空态文案，不画成组操作", async () => {
    await mount(makeQuestion([]));
    expect(container.querySelector(".asset-gallery-empty")).not.toBeNull();
    expect(container.querySelector("[data-asset-rebuild]")).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// docs/rebuild/10e §四.1：从待绑定图片绑过来的图——「解除绑定」代替「删除」
// ---------------------------------------------------------------------------

describe("AssetGallery · 10e 解除绑定", () => {
  const LOOSE: ReviewLooseImage = {
    id: "li-1",
    pageNumber: 1,
    bbox: { x: 10, y: 50, width: 30, height: 8 },
    status: "bound",
    reason: "after_answer",
    candidates: [],
    boundQuestionId: "q-1",
    boundMaterialId: null,
    boundAssetId: "a-loose",
  };

  async function mountWithLoose(onUnbindLooseImage: (id: string) => void, looseBusy = false) {
    const dispatch = vi.fn();
    const question = makeQuestion([
      asset({ id: "a-loose", bbox: LOOSE.bbox }),
      asset({ id: "a-plain", bbox: { x: 50, y: 10, width: 20, height: 10 } }),
    ]);
    await act(async () => {
      root.render(
        createElement(AssetGallery, {
          question,
          selectedAssetId: null,
          dispatch,
          looseImagesByAssetId: new Map([["a-loose", LOOSE]]),
          onUnbindLooseImage,
          looseBusy,
        }),
      );
    });
    return dispatch;
  }

  it("绑定建出的那张图标「来自待绑定图片」、只有「解除绑定」；别的图照旧是「删除」", async () => {
    const onUnbind = vi.fn();
    const dispatch = await mountWithLoose(onUnbind);
    const loose = container.querySelector<HTMLElement>('[data-asset-id="a-loose"]')!;
    const plain = container.querySelector<HTMLElement>('[data-asset-id="a-plain"]')!;
    expect(loose.textContent).toContain("来自待绑定图片");
    expect(loose.querySelector("[data-asset-remove]")).toBeNull();
    expect(plain.querySelector("[data-asset-remove]")).not.toBeNull();
    expect(plain.querySelector("[data-asset-unbind]")).toBeNull();

    await act(async () => {
      loose.querySelector<HTMLButtonElement>('[data-asset-unbind="li-1"]')!.click();
    });
    expect(onUnbind).toHaveBeenCalledWith("li-1");
    // 不走本地 REMOVE_ASSET（那张图由服务端删）。
    expect(dispatch).not.toHaveBeenCalled();
  });

  it("有请求在路上时「解除绑定」禁用", async () => {
    await mountWithLoose(vi.fn(), true);
    expect(container.querySelector<HTMLButtonElement>("[data-asset-unbind]")!.disabled).toBe(true);
  });
});
