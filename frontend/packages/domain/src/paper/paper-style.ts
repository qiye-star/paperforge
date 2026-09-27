// 组卷阶段的卷面样式（docs/rebuild/12 §4.4）。
//
// 类型与默认值逐字段照抄旧系统 `lib/paper-templates.ts:21-181`
// （`PaperStyleConfig` → `PaperStyle`，值一字不改，见 `paper/__golden__/paper-preset-golden.json`
// 与 `paper-presets.test.ts` 的黄金比对）。**不**照搬 `normalizePaperStyle`——四套预设是冻结常量，
// 不经过教师输入，不需要钳位。

export type PaperStyle = {
  pageSize: "A4" | "A3";
  orientation: "portrait" | "landscape";
  columns: 1 | 2;
  marginTop: number;
  marginRight: number;
  marginBottom: number;
  marginLeft: number;
  bodyFont: string;
  bodySize: number;
  lineHeight: number;
  letterSpacing: number;
  titleFont: string;
  titleSize: number;
  titleWeight: 400 | 500 | 700;
  titleLetterSpacing: number;
  titleLineHeight: number;
  titleMarginBottom: number;
  titleItalic: boolean;
  titleUnderline: boolean;
  subtitleSize: number;
  subtitleWeight: 400 | 500 | 700;
  subtitleLetterSpacing: number;
  sectionTitleSize: number;
  sectionTitleWeight: 400 | 500 | 700;
  sectionHeadingGap: number;
  sectionHeadingPadding: number;
  sectionDivider: "none" | "single";
  titleAlign: "left" | "center" | "right";
  headerStyle: "exam" | "classic" | "minimal" | "none";
  headerDivider: "none" | "single" | "double";
  headerBottomSpacing: number;
  headerLabel: string;
  infoStyle: "line" | "boxed";
  candidateInfoSize: number;
  candidateInfoGap: number;
  noticeStyle: "boxed" | "plain" | "hidden";
  noticeMarginTop: number;
  noticeMarginBottom: number;
  showBindingLine: boolean;
  bindingText: string;
  questionGap: number;
  sectionGap: number;
  questionNumberStyle: "decimal" | "parenthesized" | "chinese";
  questionNumberSize: number;
  questionIndent: number;
  optionColumns: 1 | 2 | 4;
  scoreStyle: "inline" | "right" | "hidden";
  footerText: string;
  showPageNumber: boolean;
};

export const defaultPaperStyle: PaperStyle = {
  pageSize: "A4",
  orientation: "portrait",
  columns: 1,
  marginTop: 18,
  marginRight: 18,
  marginBottom: 18,
  marginLeft: 18,
  bodyFont: '"Songti SC", SimSun, serif',
  bodySize: 10.5,
  lineHeight: 1.75,
  letterSpacing: 0,
  titleFont: 'SimSun, "Songti SC", serif',
  titleSize: 20,
  titleWeight: 700,
  titleLetterSpacing: 0.08,
  titleLineHeight: 1.25,
  titleMarginBottom: 2.5,
  titleItalic: false,
  titleUnderline: false,
  subtitleSize: 10.5,
  subtitleWeight: 400,
  subtitleLetterSpacing: 0,
  sectionTitleSize: 12,
  sectionTitleWeight: 700,
  sectionHeadingGap: 3.5,
  sectionHeadingPadding: 1.3,
  sectionDivider: "none",
  titleAlign: "center",
  headerStyle: "classic",
  headerDivider: "none",
  headerBottomSpacing: 4,
  headerLabel: "",
  infoStyle: "line",
  candidateInfoSize: 9.5,
  candidateInfoGap: 6,
  noticeStyle: "boxed",
  noticeMarginTop: 5,
  noticeMarginBottom: 4,
  showBindingLine: false,
  bindingText: "学校__________ 班级__________ 姓名__________ 准考证号__________",
  questionGap: 6,
  sectionGap: 8,
  questionNumberStyle: "decimal",
  questionNumberSize: 10.5,
  questionIndent: 6,
  optionColumns: 4,
  scoreStyle: "right",
  footerText: "拣题 · 教师题库助手生成",
  showPageNumber: true,
};

/** A4/A3 × 竖/横 → [宽, 高]（毫米）。 */
export function pageSizeMm(style: PaperStyle): [width: number, height: number] {
  const [w, h] = style.pageSize === "A3" ? [297, 420] : [210, 297];
  return style.orientation === "landscape" ? [h, w] : [w, h];
}

/** 照搬 `PaperPrintable.tsx:33-68` 的 CSS 变量表（约 30 个 `--paper-*`）。 */
export function paperStyleVars(style: PaperStyle): Record<string, string> {
  const [width, height] = pageSizeMm(style);
  const mm = (v: number) => `${v}mm`,
    pt = (v: number) => `${v}pt`,
    em = (v: number) => `${v}em`;
  return {
    "--paper-width": mm(width),
    "--paper-height": mm(height),
    "--paper-margin-top": mm(style.marginTop),
    "--paper-margin-right": mm(style.marginRight),
    "--paper-margin-bottom": mm(style.marginBottom),
    "--paper-margin-left": mm(style.marginLeft),
    "--paper-body-font": style.bodyFont,
    "--paper-body-size": pt(style.bodySize),
    "--paper-line-height": String(style.lineHeight),
    "--paper-letter-spacing": em(style.letterSpacing),
    "--paper-title-font": style.titleFont,
    "--paper-title-size": pt(style.titleSize),
    "--paper-title-weight": String(style.titleWeight),
    "--paper-title-spacing": em(style.titleLetterSpacing),
    "--paper-title-line-height": String(style.titleLineHeight),
    "--paper-title-gap": mm(style.titleMarginBottom),
    "--paper-subtitle-size": pt(style.subtitleSize),
    "--paper-subtitle-weight": String(style.subtitleWeight),
    "--paper-subtitle-spacing": em(style.subtitleLetterSpacing),
    "--paper-section-title-size": pt(style.sectionTitleSize),
    "--paper-section-title-weight": String(style.sectionTitleWeight),
    "--paper-section-heading-gap": mm(style.sectionHeadingGap),
    "--paper-section-heading-padding": mm(style.sectionHeadingPadding),
    "--paper-header-bottom-spacing": mm(style.headerBottomSpacing),
    "--paper-candidate-size": pt(style.candidateInfoSize),
    "--paper-candidate-gap": mm(style.candidateInfoGap),
    "--paper-notice-margin-top": mm(style.noticeMarginTop),
    "--paper-notice-margin-bottom": mm(style.noticeMarginBottom),
    "--paper-question-gap": mm(style.questionGap),
    "--paper-section-gap": mm(style.sectionGap),
    "--paper-question-number-size": pt(style.questionNumberSize),
    "--paper-question-indent": mm(style.questionIndent),
    "--paper-option-columns": String(style.optionColumns),
    "--paper-column-count": String(style.columns),
  };
}

/** 照搬 `PaperPrintable.tsx:73` 的类名拼接。`compact` 来自预设（不是 `style` 自身字段）。 */
export function paperSheetClassNames(style: PaperStyle, compact: boolean): string {
  return (
    `paper-sheet printable-paper ${compact ? "compact" : "formal"} header-${style.headerStyle} ` +
    `divider-${style.headerDivider} section-divider-${style.sectionDivider} info-${style.infoStyle} ` +
    `notice-${style.noticeStyle} score-${style.scoreStyle} title-${style.titleAlign}` +
    `${style.titleItalic ? " title-italic" : ""}${style.titleUnderline ? " title-underline" : ""}` +
    `${style.showBindingLine ? " has-binding-line" : ""}`
  );
}

/** R14：打印页边距与页码的 `@page` 规则文本。 */
export function printPageRule(style: PaperStyle): string {
  const [w, h] = pageSizeMm(style);
  const pageNumber = style.showPageNumber
    ? ` @bottom-center { content: "第 " counter(page) " 页 / 共 " counter(pages) " 页"; font-family: SimSun, "Songti SC", serif; font-size: 9pt; color: #555; }`
    : "";
  return `@page { size: ${w}mm ${h}mm; margin: ${style.marginTop}mm ${style.marginRight}mm ${style.marginBottom}mm ${style.marginLeft}mm;${pageNumber} }`;
}
