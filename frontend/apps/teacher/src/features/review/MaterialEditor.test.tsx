// @vitest-environment happy-dom
/**
 * 共用材料面板（`MaterialEditor`）与「设为共用材料」面板（`MaterialCreatePanel`）的交互契约
 * （docs/rebuild/10d §三）。两者都是 props-in / callbacks-out，落库在容器里——这里只断言按钮状态与
 * 回调的实参。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";

import { MaterialCreatePanel, type MaterialCreatePanelProps } from "./MaterialCreatePanel";
import { MaterialEditor, type MaterialEditorProps } from "./MaterialEditor";
import type { ReviewLooseImage, ReviewMaterial, ReviewQuestion, ReviewSection } from "./reviewMachine";

const SECTION: ReviewSection = {
  id: "s-2",
  label: "二、阅读理解",
  subject: "英语",
  ordinal: 1,
  isQuestionSection: true,
  pageFrom: 2,
  pageTo: 3,
  missingNumbers: [],
  subjectNeedsReview: false,
};

function question(id: string, number: string): ReviewQuestion {
  return {
    id,
    sectionId: "s-2",
    number,
    type: "single",
    stem: `第 ${number} 题`,
    options: null,
    answer: "A",
    answerSource: null,
    answerStatus: "present",
    analysis: "",
    score: 2,
    page: 2,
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

const MATERIAL: ReviewMaterial = {
  id: "m-1",
  sectionId: "s-2",
  ordinal: 0,
  content: "Read the passage and answer questions 25-27.",
  pageNumber: 2,
  regions: [],
  origin: "instruction",
  questionIds: ["q-25", "q-26", "q-27"],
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

const setTextarea = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!;

async function type(element: HTMLTextAreaElement, value: string) {
  await act(async () => {
    setTextarea.call(element, value);
    element.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

async function click(element: Element) {
  await act(async () => {
    (element as HTMLElement).click();
  });
}

function editorProps(over: Partial<MaterialEditorProps> = {}): MaterialEditorProps {
  return {
    material: MATERIAL,
    sectionLabel: SECTION.label,
    members: [question("q-25", "25"), question("q-26", "26"), question("q-27", "27")],
    onSaveContent: vi.fn(),
    onRemoveMember: vi.fn(),
    onSplit: vi.fn(),
    onSelectQuestion: vi.fn(),
    onClose: vi.fn(),
    ...over,
  };
}

async function renderEditor(props: MaterialEditorProps) {
  await act(async () => {
    root.render(createElement(MaterialEditor, props));
  });
}

describe("MaterialEditor", () => {
  it("标题写节名与小题数、来源；正文不改时「保存正文」禁用，改了才可点并回传草稿", async () => {
    const props = editorProps();
    await renderEditor(props);
    expect(container.querySelector("h2")!.textContent).toBe("二、阅读理解 · 3 道小题");
    expect(container.textContent).toContain("来源：按说明指定的范围");

    const save = container.querySelector<HTMLButtonElement>("[data-material-save]")!;
    expect(save.disabled).toBe(true);
    await type(container.querySelector<HTMLTextAreaElement>('textarea[aria-label="材料正文"]')!, "新的材料正文");
    expect(container.querySelector("[data-material-dirty]")).not.toBeNull();
    expect(save.disabled).toBe(false);
    await click(save);
    expect(props.onSaveContent).toHaveBeenCalledWith("新的材料正文");
  });

  it("服务端正文变了：草稿没动过就跟进，动过就保留教师正在写的", async () => {
    const props = editorProps();
    await renderEditor(props);
    const area = () => container.querySelector<HTMLTextAreaElement>('textarea[aria-label="材料正文"]')!;
    await renderEditor({ ...props, material: { ...MATERIAL, content: "服务端改过的正文" } });
    expect(area().value).toBe("服务端改过的正文");

    await type(area(), "教师草稿");
    await renderEditor({ ...props, material: { ...MATERIAL, content: "又一次刷新" } });
    expect(area().value).toBe("教师草稿");
  });

  it("成员按顺序列出：点题号定位，「移出」回传题 id；最后一道换成「拆开」", async () => {
    const props = editorProps();
    await renderEditor(props);
    const rows = Array.from(container.querySelectorAll<HTMLElement>("[data-material-member]"));
    expect(rows.map((row) => row.dataset.materialMember)).toEqual(["q-25", "q-26", "q-27"]);
    await click(rows[1]!.querySelector(".material-member-jump")!);
    expect(props.onSelectQuestion).toHaveBeenCalledWith("q-26");
    await click(rows[1]!.querySelector("[data-material-member-remove]")!);
    expect(props.onRemoveMember).toHaveBeenCalledWith("q-26");

    const single = editorProps({ members: [question("q-25", "25")] });
    await renderEditor(single);
    expect(container.querySelector("[data-material-member-remove]")).toBeNull();
    await click(container.querySelector("[data-material-member-split]")!);
    expect(single.onSplit).toHaveBeenCalledTimes(1);
    expect(container.querySelector(".material-last-member-hint")).not.toBeNull();
  });

  it("「拆开共用材料」「返回题目」各自回调；忙碌时按钮禁用", async () => {
    const props = editorProps();
    await renderEditor(props);
    await click(container.querySelector("[data-material-split]")!);
    expect(props.onSplit).toHaveBeenCalledTimes(1);
    await click(container.querySelector("[data-material-close]")!);
    expect(props.onClose).toHaveBeenCalledTimes(1);

    await renderEditor({ ...props, busy: true });
    expect(container.querySelector<HTMLButtonElement>("[data-material-split]")!.disabled).toBe(true);
    expect(container.querySelector<HTMLButtonElement>("[data-material-member-remove]")!.disabled).toBe(true);
  });
});

describe("MaterialCreatePanel", () => {
  function createProps(over: Partial<MaterialCreatePanelProps> = {}): MaterialCreatePanelProps {
    return {
      section: SECTION,
      candidates: [
        { question: question("q-24", "24"), inMaterial: true },
        { question: question("q-25", "25"), inMaterial: false },
        { question: question("q-26", "26"), inMaterial: false },
        { question: question("q-27", "27"), inMaterial: false },
      ],
      initialSelected: ["q-26"],
      onSubmit: vi.fn(),
      onCancel: vi.fn(),
      ...over,
    };
  }

  async function renderPanel(props: MaterialCreatePanelProps) {
    await act(async () => {
      root.render(createElement(MaterialCreatePanel, props));
    });
  }

  function checkbox(id: string): HTMLInputElement {
    return container.querySelector<HTMLInputElement>(`[data-material-candidate="${id}"]`)!;
  }

  it("列出本节全部小题：当前题默认勾上；已在别的材料里的题可见但不可勾", async () => {
    await renderPanel(createProps());
    expect(container.textContent).toContain("设为共用材料 · 二、阅读理解");
    expect(checkbox("q-26").checked).toBe(true);
    expect(checkbox("q-25").checked).toBe(false);
    expect(checkbox("q-24").disabled).toBe(true);
    expect(checkbox("q-24").closest("label")!.textContent).toContain("已在共用材料里");
  });

  it("按题号顺序提交（不是勾选先后），正文可空；一道都没勾时「创建」禁用", async () => {
    const props = createProps();
    await renderPanel(props);
    await click(checkbox("q-27"));
    await click(checkbox("q-25"));
    const submit = container.querySelector<HTMLButtonElement>("[data-material-create-submit]")!;
    expect(submit.textContent).toContain("创建（3 题）");
    await type(container.querySelector<HTMLTextAreaElement>('textarea[aria-label="新材料正文"]')!, "Passage B");
    await click(submit);
    expect(props.onSubmit).toHaveBeenCalledWith({ content: "Passage B", questionIds: ["q-25", "q-26", "q-27"] });

    await click(checkbox("q-25"));
    await click(checkbox("q-26"));
    await click(checkbox("q-27"));
    expect(submit.disabled).toBe(true);
    await click(container.querySelector("[data-material-create-cancel]")!);
    expect(props.onCancel).toHaveBeenCalledTimes(1);
  });

  it("默认勾选的题若已在材料里就不勾", async () => {
    await renderPanel(createProps({ initialSelected: ["q-24"] }));
    expect(checkbox("q-24").checked).toBe(false);
    expect(container.querySelector<HTMLButtonElement>("[data-material-create-submit]")!.disabled).toBe(true);
  });
});

describe("MaterialEditor · 10e 材料的图", () => {
  const LOOSE: ReviewLooseImage = {
    id: "li-1",
    pageNumber: 2,
    bbox: { x: 10, y: 20, width: 60, height: 20 },
    status: "bound",
    reason: "after_answer",
    candidates: [],
    boundQuestionId: null,
    boundMaterialId: "m-1",
    boundAssetId: "ma-1",
  };

  it("列出材料的图（有 URL 画缩略图，没有写「无预览」）；绑过来的那张有「解除绑定」", async () => {
    const onUnbindLooseImage = vi.fn();
    await renderEditor(
      editorProps({
        material: {
          ...MATERIAL,
          assets: [
            { id: "ma-1", pageNumber: 2, bbox: LOOSE.bbox, url: "https://minio.local/ma-1.jpg" },
            { id: "ma-2", pageNumber: 3, bbox: LOOSE.bbox, url: null },
          ],
        },
        looseImagesByAssetId: new Map([["ma-1", LOOSE]]),
        onUnbindLooseImage,
      }),
    );
    const items = Array.from(container.querySelectorAll<HTMLElement>("[data-material-asset]"));
    expect(items.map((item) => item.dataset.materialAsset)).toEqual(["ma-1", "ma-2"]);
    expect(items[0]!.querySelector("img")!.getAttribute("src")).toBe("https://minio.local/ma-1.jpg");
    expect(items[1]!.textContent).toContain("无预览");
    expect(items[1]!.querySelector("button")).toBeNull();
    await click(items[0]!.querySelector('[data-material-asset-unbind="li-1"]')!);
    expect(onUnbindLooseImage).toHaveBeenCalledWith("li-1");
  });

  it("没有图的材料不画这一块", async () => {
    await renderEditor(editorProps());
    expect(container.querySelector("[data-material-assets]")).toBeNull();
  });
});
