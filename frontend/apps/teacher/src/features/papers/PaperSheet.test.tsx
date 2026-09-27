// @vitest-environment happy-dom
/**
 * `PaperSheet`（docs/rebuild/12 Task 10）的卷面契约：变量注入与 `@page`、学生卷二道闸（模型剥答案 + 组件只画模型）、
 * 解析卷答案 / 解析 / 答案图、图片选项网格（缺字母留空格）、文字选项顺序、材料只印一次、题号连续与板块序号、
 * 考生信息栏开关、点选与浮动工具条、不印页脚与来源。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildPaperSheetModel, type PaperSheetModel, type PaperSettings, type SheetVariant } from "@jianti/domain";

import { click, createMount, type Mounted } from "../settings/shared/domTestUtils";
import {
  makeBankQuestion,
  makePrintAsset,
  makePrintData,
  makePrintItem,
  makePrintMaterial,
  makeSettings,
  type PaperPrintData,
} from "./paperFixtures";
import { PaperSheet } from "./PaperSheet";
import { fromDraft, fromPrintData } from "./sheetInputs";

let mounted: Mounted;

beforeEach(() => {
  mounted = createMount();
});

afterEach(async () => {
  await mounted.unmount();
});

function modelFrom(data: PaperPrintData, variant: SheetVariant = data.variant): PaperSheetModel {
  return buildPaperSheetModel({
    title: data.title,
    subtitle: data.subtitle,
    settings: data.settings as PaperSettings,
    ...fromPrintData(data),
    variant,
  });
}

const ANSWER_IMAGE = "https://files.example/answer-figure.png";

/** 一道带答案、解析、答案图的单选题（刻意让「打印数据」里就带着答案，验证学生卷的第二道闸）。 */
function answeredData(): PaperPrintData {
  return makePrintData({
    items: [
      makePrintItem({
        questionId: "q-1",
        stem: "一加一等于几",
        answer: "答案甲",
        analysis: "解析乙",
        options: [
          { key: "A", content: "一" },
          { key: "B", content: "二" },
        ],
        assets: [makePrintAsset({ id: "ans", role: "answer", url: ANSWER_IMAGE, label: "答案配图" })],
      }),
    ],
  });
}

function questionBlocks(): HTMLElement[] {
  return [...mounted.container.querySelectorAll<HTMLElement>(".paper-question")];
}

describe("PaperSheet 卷面结构", () => {
  it("根元素带样式变量与类名，<style> 含 @page 边距与页码", async () => {
    const model = modelFrom(makePrintData({ settings: makeSettings({ presetKey: "zhongkao_math" }) }));
    await mounted.render(<PaperSheet model={model} />);

    const article = mounted.container.querySelector<HTMLElement>("article.paper-sheet")!;
    expect(article).not.toBeNull();
    expect(article.style.getPropertyValue("--paper-title-size")).toBe("22pt");
    expect(article.style.getPropertyValue("--paper-margin-left")).toBe("22mm");
    expect(article.className).toContain("printable-paper");
    expect(article.className).toContain("header-exam");

    const css = mounted.container.querySelector("style")!.textContent!;
    expect(css).toContain("@page");
    expect(css).toContain("margin: 16mm 17mm 18mm 22mm");
    expect(css).toContain("counter(page)");
    expect(css).toContain("counter(pages)");
  });

  it("页眉：标题、副标题、考生信息栏每个字段带横线", async () => {
    await mounted.render(<PaperSheet model={modelFrom(makePrintData())} />);
    expect(mounted.container.querySelector("h1")!.textContent).toBe("初中数学练习卷");
    expect(mounted.container.querySelector(".paper-document-header p")!.textContent).toBe("建议用时 90 分钟");
    const fields = [...mounted.container.querySelectorAll(".paper-candidate-info span")].map((span) => span.textContent);
    expect(fields).toEqual(["姓名：____________", "班级：____________", "得分：____________"]);
  });

  it("考生信息栏关掉时不印", async () => {
    await mounted.render(<PaperSheet model={modelFrom(makePrintData({ settings: makeSettings({ showCandidateInfo: false }) }))} />);
    expect(mounted.container.querySelector(".paper-candidate-info")).toBeNull();
  });

  it("headerStyle = none 时不印考生信息栏；装订线开关", async () => {
    const base = modelFrom(makePrintData());
    await mounted.render(
      <PaperSheet model={{ ...base, style: { ...base.style, headerStyle: "none", showBindingLine: true, bindingText: "装订线内不要答题" } }} />,
    );
    expect(mounted.container.querySelector(".paper-candidate-info")).toBeNull();
    expect(mounted.container.querySelector(".paper-binding-line")!.textContent).toBe("装订线内不要答题");
  });

  it("注意事项按行印；为空或 noticeStyle = hidden 时不印", async () => {
    const model = modelFrom(makePrintData({ settings: makeSettings({ notice: "第一行\n第二行" }) }));
    await mounted.render(<PaperSheet model={model} />);
    const notice = mounted.container.querySelector(".paper-notice")!;
    expect(notice.querySelector("strong")!.textContent).toBe("注意事项");
    expect([...notice.querySelectorAll("p")].map((p) => p.textContent)).toEqual(["第一行", "第二行"]);

    await mounted.render(<PaperSheet model={{ ...model, notice: "  " }} />);
    expect(mounted.container.querySelector(".paper-notice")).toBeNull();

    await mounted.render(<PaperSheet model={{ ...model, style: { ...model.style, noticeStyle: "hidden" } }} />);
    expect(mounted.container.querySelector(".paper-notice")).toBeNull();
  });

  it("没有题目 → 空白试卷", async () => {
    await mounted.render(<PaperSheet model={modelFrom(makePrintData())} />);
    expect(mounted.container.querySelector(".empty-state")!.textContent).toBe("空白试卷这份试卷还没有题目。");
    expect(mounted.container.querySelector(".paper-section")).toBeNull();
  });

  it("不印页脚（旧品牌文字）", async () => {
    await mounted.render(<PaperSheet model={modelFrom(answeredData())} />);
    expect(mounted.container.querySelector("footer")).toBeNull();
    expect(mounted.container.textContent).not.toContain("拣题");
  });
});

describe("PaperSheet 学生卷 / 解析卷", () => {
  it("学生卷：没有答案、解析、答案图（即使输入里带着）", async () => {
    await mounted.render(<PaperSheet model={modelFrom(answeredData(), "student")} />);
    const text = mounted.container.textContent!;
    expect(text).toContain("一加一等于几");
    expect(text).not.toContain("答案甲");
    expect(text).not.toContain("解析乙");
    expect(text).not.toContain("答案：");
    expect(mounted.container.querySelector(".paper-answer")).toBeNull();
    const sources = [...mounted.container.querySelectorAll("img")].map((img) => img.getAttribute("src"));
    expect(sources).not.toContain(ANSWER_IMAGE);
  });

  it("解析卷：每题下方印答案、解析、答案图", async () => {
    await mounted.render(<PaperSheet model={modelFrom(answeredData(), "answers")} />);
    const answer = mounted.container.querySelector(".paper-question .paper-answer.printable-answer")!;
    expect(answer.textContent).toContain("答案：");
    expect(answer.textContent).toContain("答案甲");
    expect(answer.textContent).toContain("解析：");
    expect(answer.textContent).toContain("解析乙");
    const img = answer.querySelector<HTMLImageElement>("figure.paper-asset-stage img")!;
    expect(img.getAttribute("src")).toBe(ANSWER_IMAGE);
    expect(answer.querySelector("figcaption")!.textContent).toBe("答案配图");
  });
});

describe("PaperSheet 题块", () => {
  it("题干图、填空线、解答题作答区、右侧分值", async () => {
    const data = makePrintData({
      items: [
        makePrintItem({
          questionId: "q-1",
          type: "fill",
          stem: "填一个数",
          score: 2.5,
          assets: [makePrintAsset({ id: "fig", role: "question", url: "https://files.example/stem.png", label: "" })],
        }),
        makePrintItem({ questionId: "q-2", type: "answer", sectionId: "subjective", stem: "证明", score: 10 }),
      ],
    });
    await mounted.render(<PaperSheet model={modelFrom(data)} />);
    const [fill, answer] = questionBlocks();

    expect(fill!.querySelector(".paper-fill-blank")).not.toBeNull();
    expect(fill!.querySelector("figure.paper-asset-stage img")!.getAttribute("src")).toBe("https://files.example/stem.png");
    expect(fill!.querySelector("figcaption")!.textContent).toBe("第 1 题的图片");
    expect(fill!.querySelector(".paper-question-line > .paper-question-score")!.textContent).toBe("（2.5 分）");

    const space = answer!.querySelector<HTMLElement>("div.answer-space")!;
    expect(space.style.height).toBe("180px");
    expect(fill!.querySelector(".answer-space")).toBeNull();
  });

  it("scoreStyle = inline 印在题干里，hidden 不印", async () => {
    const base = modelFrom(makePrintData({ items: [makePrintItem({ score: 4 })] }));
    await mounted.render(<PaperSheet model={{ ...base, style: { ...base.style, scoreStyle: "inline" } }} />);
    expect(mounted.container.querySelector(".paper-question-stem .paper-question-score.inline")!.textContent).toBe("（4 分）");

    await mounted.render(<PaperSheet model={{ ...base, style: { ...base.style, scoreStyle: "hidden" } }} />);
    expect(mounted.container.querySelector(".paper-question-score")).toBeNull();
  });

  it("文字选项按原顺序印在 .paper-options", async () => {
    const data = makePrintData({
      items: [
        makePrintItem({
          options: [
            { key: "C", content: "丙" },
            { key: "A", content: "甲" },
            { key: "B", content: "乙" },
          ],
        }),
      ],
    });
    await mounted.render(<PaperSheet model={modelFrom(data)} />);
    const spans = [...mounted.container.querySelectorAll(".paper-options > span")];
    expect(spans.map((span) => span.querySelector("b")!.textContent)).toEqual(["C.", "A.", "B."]);
    expect(spans.map((span) => span.textContent)).toEqual(["C. 丙", "A. 甲", "B. 乙"]);
    expect(mounted.container.querySelector(".paper-option-images")).toBeNull();
  });

  it("图片选项：四格 A~D，缺的字母留空格，内联列数与高宽比", async () => {
    const data = makePrintData({
      items: [
        makePrintItem({
          options: [{ key: "B", content: "说明乙" }],
          assets: [
            makePrintAsset({ id: "oa", role: "option", optionKey: "A", url: "https://files.example/oa.png", width: 200, height: 100 }),
            makePrintAsset({ id: "ob", role: "option", optionKey: "B", url: "https://files.example/ob.png", width: 100, height: 100 }),
            makePrintAsset({ id: "od", role: "option", optionKey: "D", url: "https://files.example/od.png", width: 400, height: 100 }),
          ],
        }),
      ],
    });
    await mounted.render(<PaperSheet model={modelFrom(data)} />);

    const grid = mounted.container.querySelector<HTMLElement>(".paper-option-images")!;
    expect(grid.style.getPropertyValue("--option-image-columns")).toBe("4");
    expect(grid.style.getPropertyValue("--option-image-aspect-ratio")).toBe("1 / 1");
    const cells = [...grid.querySelectorAll(".paper-option-image")];
    expect(cells).toHaveLength(4);
    expect(cells.map((cell) => cell.querySelector(".caption b")!.textContent)).toEqual(["A.", "B.", "C.", "D."]);
    expect(cells.map((cell) => cell.querySelector(".frame img")?.getAttribute("src") ?? null)).toEqual([
      "https://files.example/oa.png",
      "https://files.example/ob.png",
      null,
      "https://files.example/od.png",
    ]);
    expect(cells[1]!.querySelector(".caption")!.textContent).toBe("B. 说明乙");
    expect(mounted.container.querySelector(".paper-options")).toBeNull();
  });

  it("题号全卷连续，板块标题带中文序号与分值说明", async () => {
    const data = makePrintData({
      items: [
        makePrintItem({ questionId: "q-1", sectionId: "objective", score: 5 }),
        makePrintItem({ questionId: "q-2", sectionId: "objective", score: 5 }),
        makePrintItem({ questionId: "q-3", sectionId: "subjective", type: "answer", score: 10 }),
      ],
    });
    await mounted.render(<PaperSheet model={modelFrom(data)} />);

    expect(questionBlocks().map((block) => block.querySelector(".paper-question-line > b")!.textContent)).toEqual(["1.", "2.", "3."]);
    const headings = [...mounted.container.querySelectorAll(".paper-section-heading")];
    expect(headings.map((heading) => heading.querySelector("h2")!.textContent)).toEqual(["一、客观题", "二、解答题"]);
    expect(headings[0]!.querySelector("span")!.textContent).toBe("（本大题共 2 小题，每小题 5 分，共 10 分）");
    expect(mounted.container.querySelectorAll(".paper-section-list > .paper-section")).toHaveLength(2);
  });
});

describe("PaperSheet 共用材料", () => {
  function materialData(variant: SheetVariant): PaperPrintData {
    return makePrintData({
      variant,
      items: [
        makePrintItem({ questionId: "q-0", stem: "独立题" }),
        makePrintItem({ questionId: "q-1", stem: "小题一", materialId: "m-1" }),
        makePrintItem({ questionId: "q-2", stem: "小题二", materialId: "m-1" }),
      ],
      materials: [
        makePrintMaterial({
          id: "m-1",
          content: "春眠不觉晓的阅读材料",
          assets: [{ id: "mi", label: "材料图", url: "https://files.example/material.png", width: 100, height: 80 }],
        }),
      ],
    });
  }

  it("学生卷：材料正文与材料图只印一次，在组内第一题之前，不印材料标题，不占题号", async () => {
    await mounted.render(<PaperSheet model={modelFrom(materialData("student"))} />);
    const text = mounted.container.textContent!;
    expect(text.split("春眠不觉晓的阅读材料")).toHaveLength(2);
    expect(text).not.toContain("阅读材料（第");

    const materials = mounted.container.querySelectorAll(".paper-material");
    expect(materials).toHaveLength(1);
    const material = materials[0]!;
    expect(mounted.container.querySelector(".paper-material-heading")).toBeNull();
    const materialImages = [...mounted.container.querySelectorAll("img")].filter(
      (img) => img.getAttribute("src") === "https://files.example/material.png",
    );
    expect(materialImages).toHaveLength(1);
    expect(material.contains(materialImages[0]!)).toBe(true);

    const children = [...mounted.container.querySelector(".paper-section")!.children];
    const materialIndex = children.indexOf(material);
    const firstSubQuestion = questionBlocks()[1]!;
    expect(materialIndex).toBeGreaterThan(children.indexOf(questionBlocks()[0]!));
    expect(materialIndex).toBeLessThan(children.indexOf(firstSubQuestion));
    expect(questionBlocks().map((block) => block.querySelector(".paper-question-line > b")!.textContent)).toEqual(["1.", "2.", "3."]);
  });

  it("解析卷：材料只印标题，不印正文与材料图", async () => {
    await mounted.render(<PaperSheet model={modelFrom(materialData("answers"))} />);
    const material = mounted.container.querySelector(".paper-material")!;
    expect(material.textContent).toBe("阅读材料（第 2～3 题）");
    expect(material.querySelector("img")).toBeNull();
    expect(mounted.container.textContent).not.toContain("春眠不觉晓的阅读材料");
  });
});

describe("PaperSheet 点选与工具条", () => {
  function twoQuestions(): PaperSheetModel {
    return modelFrom(
      makePrintData({ items: [makePrintItem({ questionId: "q-1" }), makePrintItem({ questionId: "q-2", stem: "第二题" })] }),
    );
  }

  it("有 selection：点题块回调 id，选中的题加 is-selected 并在块内渲染 no-print 工具条", async () => {
    const onSelect = vi.fn();
    const renderToolbar = vi.fn((id: string) => <button type="button">移出 {id}</button>);
    await mounted.render(
      <PaperSheet model={twoQuestions()} selection={{ selectedQuestionId: "q-2", onSelect, renderToolbar }} />,
    );

    const [first, second] = questionBlocks();
    expect(first!.classList.contains("is-selected")).toBe(false);
    expect(second!.classList.contains("is-selected")).toBe(true);
    expect(first!.querySelector(".no-print")).toBeNull();
    const toolbar = second!.querySelector(".no-print")!;
    expect(toolbar.textContent).toBe("移出 q-2");
    expect(renderToolbar).toHaveBeenCalledWith("q-2");
    expect(renderToolbar).not.toHaveBeenCalledWith("q-1");

    await click(first);
    expect(onSelect).toHaveBeenCalledWith("q-1");

    onSelect.mockClear();
    await click(toolbar.querySelector("button"));
    expect(onSelect).not.toHaveBeenCalled();
  });

  it("有 selection：题块可用键盘选中（Enter）", async () => {
    const onSelect = vi.fn();
    await mounted.render(
      <PaperSheet model={twoQuestions()} selection={{ selectedQuestionId: null, onSelect, renderToolbar: () => null }} />,
    );
    const first = questionBlocks()[0]!;
    expect(first.getAttribute("tabindex")).toBe("0");
    first.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    expect(onSelect).toHaveBeenCalledWith("q-1");
  });

  it("无 selection：题块不可点、没有 is-selected 与工具条", async () => {
    await mounted.render(<PaperSheet model={twoQuestions()} />);
    const first = questionBlocks()[0]!;
    expect(first.getAttribute("tabindex")).toBeNull();
    expect(first.getAttribute("role")).toBeNull();
    expect(mounted.container.querySelector(".is-selected")).toBeNull();
    expect(mounted.container.querySelector(".no-print")).toBeNull();
  });
});

describe("PaperSheet 不印来源", () => {
  it("组卷草稿（题库卡片带来源）渲染出来没有「来源」「上传」字样", async () => {
    const question = makeBankQuestion({
      id: "q-1",
      stem: "草稿里的题",
      sources: [
        {
          documentId: "doc-1",
          documentName: "2021 期中卷.pdf",
          generatedFrom: null,
          hasAnswer: true,
          number: "3",
          origin: "original",
          questionId: "q-1",
          sectionLabel: "一、选择题",
          sourceRemoved: false,
          uploadedAt: "2026-09-27T02:49:00Z",
        },
      ],
    });
    const settings = makeSettings();
    for (const variant of ["student", "answers"] as const) {
      const model = buildPaperSheetModel({
        title: "卷",
        subtitle: "",
        settings,
        ...fromDraft([{ questionId: "q-1", sectionId: "objective", score: 5 }], { "q-1": question }),
        variant,
      });
      await mounted.render(<PaperSheet model={model} />);
      const text = mounted.container.textContent!;
      expect(text).toContain("草稿里的题");
      expect(text).not.toContain("来源");
      expect(text).not.toContain("上传");
      expect(text).not.toContain("2021 期中卷");
    }
  });
});
