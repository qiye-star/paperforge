/**
 * 题目来源标注（docs/rebuild/10f §五）。
 *
 * 时间断言**与运行机器的时区无关**：输入串由本地时间 `new Date(2026, 8, 27, 10, 49)` 反推出 UTC 的 ISO 串，
 * 格式化回来应当还是本地的「9月27日 10:49」——无论测试跑在哪个时区。
 */
import { describe, expect, it } from "vitest";

import {
  formatQuestionSource,
  formatVariationSource,
  isGeneratedDocumentName,
  questionSourceDocumentTitle,
  questionSourceLocation,
  type QuestionSourceFields,
} from "./question-source";

/** 本地 2026-09-27 10:49 对应的 UTC ISO 串（带 `Z`）。 */
const LOCAL_1049 = new Date(2026, 8, 27, 10, 49, 30).toISOString();

function source(over: Partial<QuestionSourceFields> = {}): QuestionSourceFields {
  return {
    documentName: "2021答案.pdf",
    sectionLabel: "数学部分",
    number: "11",
    uploadedAt: LOCAL_1049,
    sourceRemoved: false,
    origin: "original",
    generatedFrom: null,
    ...over,
  };
}

/** 变式采用时合成的文档里的一道题：服务端给 `sourceRemoved: true`（合成文档没有原卷，这一位兼作写锁）。 */
function generated(over: Partial<QuestionSourceFields> = {}): QuestionSourceFields {
  return source({
    documentName: "AI 变式 · 2021答案.pdf",
    sectionLabel: "AI 变式",
    number: "1",
    sourceRemoved: true,
    origin: "generated",
    generatedFrom: { documentName: "2021答案.pdf", sectionLabel: "数学部分", number: "11" },
    ...over,
  });
}

describe("formatQuestionSource", () => {
  it("标题＝文档名（去 .pdf）· 节名 · 第 N 题；说明＝「M月D日 HH:mm 上传」", () => {
    expect(formatQuestionSource(source())).toEqual({
      title: "2021答案 · 数学部分 · 第 11 题",
      detail: "9月27日 10:49 上传",
    });
  });

  it("原卷已移除：说明后加「 · 原卷已移除」", () => {
    expect(formatQuestionSource(source({ sourceRemoved: true })).detail).toBe("9月27日 10:49 上传 · 原卷已移除");
  });

  it("节名为空（或只有空白）时略过那一段", () => {
    expect(formatQuestionSource(source({ sectionLabel: "" })).title).toBe("2021答案 · 第 11 题");
    expect(formatQuestionSource(source({ sectionLabel: "  " })).title).toBe("2021答案 · 第 11 题");
  });

  it(".pdf 大小写都去掉；只去末尾那一个，文件名中间的点不动", () => {
    expect(formatQuestionSource(source({ documentName: "2021答案.PDF" })).title).toBe("2021答案 · 数学部分 · 第 11 题");
    expect(formatQuestionSource(source({ documentName: "高三.一模.Pdf" })).title).toBe("高三.一模 · 数学部分 · 第 11 题");
    expect(formatQuestionSource(source({ documentName: "2021答案" })).title).toBe("2021答案 · 数学部分 · 第 11 题");
  });

  it("没有时区后缀的按 UTC 解释；+00:00、微秒小数、空格分隔都能解析", () => {
    const expected = "9月27日 10:49 上传";
    const base = LOCAL_1049.replace(/\.\d{3}Z$/, "");
    expect(formatQuestionSource(source({ uploadedAt: base })).detail).toBe(expected);
    expect(formatQuestionSource(source({ uploadedAt: `${base}.123456+00:00` })).detail).toBe(expected);
    expect(formatQuestionSource(source({ uploadedAt: `${base.replace("T", " ")}.123456` })).detail).toBe(expected);
  });

  it("小时与分钟补零，月日不补", () => {
    const uploadedAt = new Date(2026, 0, 5, 7, 3).toISOString();
    expect(formatQuestionSource(source({ uploadedAt })).detail).toBe("1月5日 07:03 上传");
  });

  it("时间解析不了：写「上传时间未知」，不悄悄省掉时间那一段", () => {
    expect(formatQuestionSource(source({ uploadedAt: "不是时间" })).detail).toBe("上传时间未知");
    expect(formatQuestionSource(source({ uploadedAt: "", sourceRemoved: true })).detail).toBe(
      "上传时间未知 · 原卷已移除",
    );
  });
});

describe("formatQuestionSource：变式合成文档（origin = generated）", () => {
  it("标题写「变式 · 源自《父题文档》第 N 题」：去掉前缀与扩展名、不写节名、不写合成文档自己的题号，不出现「AI」", () => {
    const title = formatQuestionSource(generated()).title;
    expect(title).toBe("变式 · 源自《2021答案》第 11 题");
    expect(title).not.toMatch(/AI/i);
  });

  it("说明只有时间：不写「上传」，也不写「原卷已移除」（合成文档本来就没有原卷）", () => {
    expect(formatQuestionSource(generated()).detail).toBe("9月27日 10:49");
  });

  it("父题题号为空时不接题号；父题文档本身是变式文档时照样去掉前缀", () => {
    const from = { documentName: "2021答案.pdf", sectionLabel: " ", number: "11" };
    expect(formatQuestionSource(generated({ generatedFrom: from })).title).toBe("变式 · 源自《2021答案》第 11 题");
    expect(formatQuestionSource(generated({ generatedFrom: { ...from, number: "" } })).title).toBe(
      "变式 · 源自《2021答案》",
    );
    expect(
      formatQuestionSource(generated({ generatedFrom: { ...from, documentName: "AI 变式 · 2021答案.pdf" } })).title,
    ).toBe("变式 · 源自《2021答案》第 11 题");
  });

  it("父题已删除（generatedFrom 为 null）：按合成文档名退回「变式 · 源自《2021答案》」", () => {
    expect(formatQuestionSource(generated({ generatedFrom: null }))).toEqual({
      title: "变式 · 源自《2021答案》",
      detail: "9月27日 10:49",
    });
  });

  it("时间解析不了：写「时间未知」", () => {
    expect(formatQuestionSource(generated({ uploadedAt: "不是时间" })).detail).toBe("时间未知");
  });
});

describe("questionSourceDocumentTitle / questionSourceLocation", () => {
  it("文档名去 .pdf 并去首尾空白；去完为空退回原名", () => {
    expect(questionSourceDocumentTitle(" 2021答案.pdf ")).toBe("2021答案");
    expect(questionSourceDocumentTitle(".pdf")).toBe(".pdf");
  });

  it("位置段：节名 · 第 N 题，空的那段略过", () => {
    expect(questionSourceLocation({ sectionLabel: "数学部分", number: " 11 " })).toBe("数学部分 · 第 11 题");
    expect(questionSourceLocation({ sectionLabel: "", number: "3" })).toBe("第 3 题");
    expect(questionSourceLocation({ sectionLabel: "英语部分", number: "" })).toBe("英语部分");
  });
});

describe("formatVariationSource（09c §7.7）", () => {
  it.each([
    ["AI 变式 · 2021答案.pdf", "变式 · 源自《2021答案》"],
    ["AI 变式 · AI 变式 · 2021答案", "变式 · 源自《2021答案》"],
    ["2021答案.PDF", "变式 · 源自《2021答案》"],
    ["  期中卷 ", "变式 · 源自《期中卷》"],
    ["AI 变式 · ", "变式题"],
  ])("%s → %s", (name, expected) => {
    expect(formatVariationSource(name)).toBe(expected);
  });
});

describe("isGeneratedDocumentName（09c §7.10）", () => {
  it.each([
    ["AI 变式 · 2021答案.pdf", true],
    ["  AI变式·期中卷", true],
    ["ai 变式 · x", true],
    ["2021答案.pdf", false],
    ["期中卷 AI 变式 · 附", false],
    ["", false],
  ])("%s → %s", (name, expected) => {
    expect(isGeneratedDocumentName(name)).toBe(expected);
  });
});
