import { describe, expect, it } from "vitest";
import { DEFAULT_SECTION, parseSections, sectionForOffset } from "./parseSections";

describe("parseSections", () => {
  it("没有锚点时全卷为单节（default）", () => {
    expect(parseSections("普普通通的一段文字，没有任何分节标记。")).toEqual([DEFAULT_SECTION]);
  });

  it("识别 08b 文档实测的全部锚点，按出现顺序编号", () => {
    const text = [
      "【英语部分】第一题……",
      "【语文部分】第一题……",
      "【数学部分】第一题……",
      "【模拟题目】例1……",
      "【正式题目】1. 已知……",
      "【考情汇总】本次考试情况说明……",
    ].join("\n");
    const sections = parseSections(text);
    expect(sections.map((s) => s.label)).toEqual([
      "英语部分",
      "语文部分",
      "数学部分",
      "模拟题目",
      "正式题目",
      "考情汇总",
    ]);
    expect(sections.map((s) => s.ordinal)).toEqual([1, 2, 3, 4, 5, 6]);
  });

  it("学科部分节提取出正确的 subject，非学科节 subject 为 null", () => {
    const sections = parseSections("【英语部分】……\n【模拟题目】……");
    expect(sections[0]?.subject).toBe("英语");
    expect(sections[1]?.subject).toBeNull();
  });

  it("【考情汇总】标记为非题目节", () => {
    const sections = parseSections("【正式题目】1. 已知……\n【考情汇总】说明……");
    expect(sections[0]?.isQuestionSection).toBe(true);
    expect(sections[1]?.isQuestionSection).toBe(false);
  });

  it("「须知」「说明」类关键词同样判定为非题目节（呼应 v5 提示词的考生须知例子）", () => {
    const sections = parseSections("【考生须知】……\n【评分说明】……\n【正式题目】……");
    expect(sections[0]?.isQuestionSection).toBe(false);
    expect(sections[1]?.isQuestionSection).toBe(false);
    expect(sections[2]?.isQuestionSection).toBe(true);
  });

  it("模拟题目与正式题目各自独立成节，都是题目节", () => {
    const sections = parseSections("【模拟题目】例1……\n【正式题目】1. ……");
    expect(sections.every((s) => s.isQuestionSection)).toBe(true);
    expect(sections.map((s) => s.label)).toEqual(["模拟题目", "正式题目"]);
  });

  it("startOffset 记录锚点在全文中的字符位置", () => {
    const text = "前置文字\n【英语部分】正文";
    const sections = parseSections(text);
    expect(sections[0]?.startOffset).toBe(text.indexOf("【英语部分】"));
  });
});

describe("sectionForOffset", () => {
  it("偏移量落在两个锚点之间时归属前一个锚点开启的节", () => {
    const text = "【英语部分】AAAA【数学部分】BBBB";
    const sections = parseSections(text);
    const englishSection = sections[0];
    const mathSection = sections[1];
    expect(englishSection).toBeDefined();
    expect(mathSection).toBeDefined();

    const midEnglish = text.indexOf("AAAA");
    const midMath = text.indexOf("BBBB");
    expect(sectionForOffset(sections, midEnglish)).toBe(englishSection);
    expect(sectionForOffset(sections, midMath)).toBe(mathSection);
  });

  it("偏移量正好落在锚点起始位置时归属该锚点自己开启的节", () => {
    const text = "【英语部分】AAAA";
    const sections = parseSections(text);
    const section = sections[0];
    expect(section).toBeDefined();
    expect(sectionForOffset(sections, text.indexOf("【英语部分】"))).toBe(section);
  });

  it("没有锚点时任何偏移量都归属 default 节", () => {
    const sections = parseSections("没有分节的一段文字");
    expect(sectionForOffset(sections, 3)).toBe(DEFAULT_SECTION);
  });
});
