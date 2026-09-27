import { describe, expect, it } from "vitest";

import { defaultPaperStyle, pageSizeMm, paperSheetClassNames, paperStyleVars, printPageRule, type PaperStyle } from "./paper-style";

describe("paperStyleVars", () => {
  it("默认样式下逐键输出约 30 个 --paper-* 变量", () => {
    expect(paperStyleVars(defaultPaperStyle)).toEqual({
      "--paper-width": "210mm",
      "--paper-height": "297mm",
      "--paper-margin-top": "18mm",
      "--paper-margin-right": "18mm",
      "--paper-margin-bottom": "18mm",
      "--paper-margin-left": "18mm",
      "--paper-body-font": '"Songti SC", SimSun, serif',
      "--paper-body-size": "10.5pt",
      "--paper-line-height": "1.75",
      "--paper-letter-spacing": "0em",
      "--paper-title-font": 'SimSun, "Songti SC", serif',
      "--paper-title-size": "20pt",
      "--paper-title-weight": "700",
      "--paper-title-spacing": "0.08em",
      "--paper-title-line-height": "1.25",
      "--paper-title-gap": "2.5mm",
      "--paper-subtitle-size": "10.5pt",
      "--paper-subtitle-weight": "400",
      "--paper-subtitle-spacing": "0em",
      "--paper-section-title-size": "12pt",
      "--paper-section-title-weight": "700",
      "--paper-section-heading-gap": "3.5mm",
      "--paper-section-heading-padding": "1.3mm",
      "--paper-header-bottom-spacing": "4mm",
      "--paper-candidate-size": "9.5pt",
      "--paper-candidate-gap": "6mm",
      "--paper-notice-margin-top": "5mm",
      "--paper-notice-margin-bottom": "4mm",
      "--paper-question-gap": "6mm",
      "--paper-section-gap": "8mm",
      "--paper-question-number-size": "10.5pt",
      "--paper-question-indent": "6mm",
      "--paper-option-columns": "4",
      "--paper-column-count": "1",
    });
  });

  it("横向 A3 时宽高互换", () => {
    const style: PaperStyle = { ...defaultPaperStyle, pageSize: "A3", orientation: "landscape" };
    const vars = paperStyleVars(style);
    expect(vars["--paper-width"]).toBe("420mm");
    expect(vars["--paper-height"]).toBe("297mm");
    expect(pageSizeMm(style)).toEqual([420, 297]);
  });
});

describe("pageSizeMm", () => {
  it("A4 竖版为 [210, 297]", () => {
    expect(pageSizeMm(defaultPaperStyle)).toEqual([210, 297]);
  });

  it("A3 竖版为 [297, 420]", () => {
    expect(pageSizeMm({ ...defaultPaperStyle, pageSize: "A3" })).toEqual([297, 420]);
  });
});

describe("printPageRule", () => {
  it("showPageNumber 为真时带 @bottom-center 页码规则", () => {
    const rule = printPageRule(defaultPaperStyle);
    expect(rule).toContain("@page { size: 210mm 297mm; margin: 18mm 18mm 18mm 18mm;");
    expect(rule).toContain('@bottom-center { content: "第 " counter(page) " 页 / 共 " counter(pages) " 页"');
  });

  it("showPageNumber 为假时不带页码规则", () => {
    const rule = printPageRule({ ...defaultPaperStyle, showPageNumber: false });
    expect(rule).toBe("@page { size: 210mm 297mm; margin: 18mm 18mm 18mm 18mm; }");
    expect(rule).not.toContain("@bottom-center");
  });
});

describe("paperSheetClassNames", () => {
  it("默认样式 + formal 的类名拼接", () => {
    expect(paperSheetClassNames(defaultPaperStyle, false)).toBe(
      "paper-sheet printable-paper formal header-classic divider-none section-divider-none info-line notice-boxed score-right title-center",
    );
  });

  it("compact + 斜体/下划线/装订线全开时追加对应类名", () => {
    const style: PaperStyle = { ...defaultPaperStyle, titleItalic: true, titleUnderline: true, showBindingLine: true };
    expect(paperSheetClassNames(style, true)).toBe(
      "paper-sheet printable-paper compact header-classic divider-none section-divider-none info-line notice-boxed score-right title-center title-italic title-underline has-binding-line",
    );
  });
});
