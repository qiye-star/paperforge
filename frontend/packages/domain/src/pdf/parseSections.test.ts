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

  it("真实数据的干扰项——成语选项与知识点标注不误判为分节锚点（2020答案.pdf 实测）", () => {
    const text = [
      "A.他的作文写得很好，【文不加点】，稿件几乎每投必中。",
      "B.如果我们能像祖逖那样【闻鸡起舞】，坚持学习。",
      "答案解析：",
      "【考点】简单应用题。买（13-3）=160元，",
      "【正式题目】1. 已知……",
    ].join("\n");
    const sections = parseSections(text);
    // 「正式题目」之前的内容（A/B 选项、答案解析、【考点】标注）没有任何真正的分节
    // 锚点覆盖——08b 第二阶段起，这段内容会被一个隐式的开头节接住而不是静默丢弃
    // （见 parseSections.ts 模块 docstring「08b 第二阶段」一节），本测试原本要验证的
    // 「成语/知识点标注不误判为分节锚点」这条断言不受影响：新增的这个节不叫任何一个
    // 干扰项的名字。
    expect(sections.map((s) => s.label)).toEqual(["第1节（结构推断）", "正式题目"]);
  });

  it("真实数据的干扰项——裸「【题目】」是逐题体裁标注，不是分节锚点（2024答案.pdf 实测）", () => {
    const text = [
      "【语文部分】共 18-20 题",
      "【古文阅读】东坡南迁度岭……",
      "【题目】下列文言词汇解释错误的一项是？",
      "【题目】对于下面句子停顿判断正确的是？",
      "【数学部分】① 考点：应用题、计算、几何、图像问题等；",
    ].join("\n");
    const sections = parseSections(text);
    expect(sections.map((s) => s.label)).toEqual(["语文部分", "数学部分"]);
  });

  it("startOffset 记录锚点在全文中的字符位置", () => {
    const text = "前置文字\n【英语部分】正文";
    const sections = parseSections(text);
    // sections[0] 是覆盖「前置文字」的隐式开头节（见上一条测试的说明），
    // 「【英语部分】」自己的锚点是 sections[1]。
    expect(sections[1]?.startOffset).toBe(text.indexOf("【英语部分】"));
  });

  it("锚点前有无关内容时，这段内容归入一个隐式开头节而不是被丢弃", () => {
    const text = "前置文字\n【英语部分】正文";
    const sections = parseSections(text);
    expect(sections).toHaveLength(2);
    // 「前置文字」没有任何选项行，判不出是题目内容——见下一条测试关于开头节的说明。
    expect(sections[0]).toMatchObject({ startOffset: 0, isQuestionSection: false });
    expect(sections[1]?.label).toBe("英语部分");
  });

  it("开头隐式节没有选项行时判定为非题目节——真实数据（2024答案.pdf）暴露过开头是" +
    "一段用「1./2./3.」编号的机考流程说明文字，完全没有选项，不能当题目节处理", () => {
    const text = [
      "2024 年武汉外国语学校初中部招生（小升初）机考试题",
      "1.考生们先是在候考教室等待，老师会发放号码贴纸。",
      "2.据同学们反映，考场内均配备台式一体机或笔记本电脑。",
      "3.正式考试答题界面如下图所示，是按照英语、语文、数学的顺序进行考察的。",
      "【英语部分】",
      "1.What is this? ()",
      "A.Cat B.Dog",
    ].join("\n");
    const sections = parseSections(text);
    expect(sections.map((s) => s.label)).toEqual(["第1节（结构推断）", "英语部分"]);
    expect(sections[0]?.isQuestionSection).toBe(false);
  });

  it("开头隐式节真的有选项行时仍判定为题目节", () => {
    const text = [
      "A.他的作文写得很好，比喻恰当。",
      "B.他的作文写得不好，逻辑混乱。",
      "【正式题目】",
      "1.已知……",
    ].join("\n");
    const sections = parseSections(text);
    expect(sections[0]?.isQuestionSection).toBe(true);
  });

  it("第一个锚点就在全文开头时，不产生多余的隐式开头节", () => {
    const sections = parseSections("【英语部分】正文");
    expect(sections).toHaveLength(1);
    expect(sections[0]?.label).toBe("英语部分");
  });
});

describe("parseSections——题号回退推断学科边界（08b 第二阶段）", () => {
  it("没有任何关键词锚点时，题号从高位回退到 1/2 附近仍能推断出结构分节", () => {
    const text = [
      "1.What is the capital of France? ()",
      "A.Paris B.London C.Berlin D.Rome",
      "2.Which word means happy? ()",
      "A.Sad B.Glad C.Angry D.Tired",
      "3.Which word means sad? ()",
      "A.Sad B.Glad C.Angry D.Tired",
      "4.Which word means angry? ()",
      "A.Sad B.Glad C.Angry D.Tired",
      "5.abcdefg English question here ()",
      "1.计算 12+34 的结果是多少？()",
      "A.44 B.45 C.46 D.47",
      "2.一个数的3倍是90，求这个数。()",
      "A.28 B.29 C.30 D.31",
    ].join("\n");
    const sections = parseSections(text);
    expect(sections).toHaveLength(2);
    expect(sections[0]?.subject).toBe("英语");
    expect(sections[0]?.label).toBe("英语部分");
    expect(sections[1]?.subject).toBe("数学");
    expect(sections[1]?.label).toBe("数学部分");
    expect(sections.every((s) => s.isQuestionSection)).toBe(true);
    expect(sections.map((s) => s.source)).toEqual(["structural", "structural"]);
  });

  it("内容特征猜不出学科时，用带「结构推断」字样的占位标签而不是瞎猜", () => {
    const text = [
      "1.图中阴影部分面积是多少？()",
      "A.甲 B.乙 C.丙 D.丁",
      "2.下列哪个图形面积最大？()",
      "A.甲 B.乙 C.丙 D.丁",
      "3.下列哪个图形周长最大？()",
      "A.甲 B.乙 C.丙 D.丁",
      "4.下列哪个图形边数最多？()",
      "A.甲 B.乙 C.丙 D.丁",
      "1.下列哪个选项正确？()",
      "A.甲 B.乙 C.丙 D.丁",
    ].join("\n");
    const sections = parseSections(text);
    expect(sections).toHaveLength(2);
    expect(sections[1]?.subject).toBeNull();
    expect(sections[1]?.label).toContain("结构推断");
  });

  it("真实噪声题号序列（docs/rebuild/16 记录）不误触发结构分节——32/12 都不是回退", () => {
    // 「1, 2, 32, 12, 13, 15..18」——32 与 12 都不满足「≤2」，不应被判定为学科边界。
    const text = [
      "1.第一题 ()",
      "A.甲 B.乙",
      "2.第二题 ()",
      "A.甲 B.乙",
      "32.第三题 ()",
      "A.甲 B.乙",
      "12.第四题 ()",
      "A.甲 B.乙",
      "13.第五题 ()",
      "A.甲 B.乙",
    ].join("\n");
    const sections = parseSections(text);
    expect(sections).toHaveLength(1);
    expect(sections[0]?.source).toBeUndefined(); // 走 DEFAULT_SECTION，不是结构推断
  });

  it("关键词锚点与结构推断锚点共存——关键词覆盖到的回退不重复插入结构节", () => {
    const text = [
      "【英语部分】",
      "1.What is this? ()",
      "A.Cat B.Dog",
      "24.Last English question ()",
      "A.Cat B.Dog",
      "【数学部分】",
      "1.计算 1+1 等于多少？()",
      "A.1 B.2",
    ].join("\n");
    const sections = parseSections(text);
    // 两次回退（English 内部不存在回退；English→Math 的回退紧跟在「【数学部分】」
    // 关键词锚点之后，应当被判定为「已覆盖」，不重复插入结构节）。
    expect(sections.map((s) => s.label)).toEqual(["英语部分", "数学部分"]);
    expect(sections.map((s) => s.source)).toEqual(["keyword", "keyword"]);
  });

  it("关键词锚点没有覆盖到的回退仍然会被结构推断补上，两种节共存", () => {
    // 关键词锚点「【正式题目】」离后面这次真正的学科切换很远（中间隔了大量正文，
    // 现实中就是"这一节本身还有一大堆题目"）——不能因为全文里存在过一个关键词锚点，
    // 就认定所有后续回退都"已覆盖"，必须看这次回退附近有没有*紧邻*的关键词锚点。
    const filler = Array.from({ length: 15 }, (_, i) => `${i + 2}.正式题第${i + 2}题，题干内容占位填充文字。\nA.甲 B.乙 C.丙 D.丁`);
    const text = [
      "【正式题目】",
      "1.正式题第一题 ()",
      "A.甲 B.乙",
      ...filler,
      "24.正式题最后一题 ()",
      "A.甲 B.乙",
      "1.英文 English question appears here without any keyword anchor ()",
      "A.Cat B.Dog",
    ].join("\n");
    const sections = parseSections(text);
    expect(sections.map((s) => s.label)).toEqual(["正式题目", "英语部分"]);
    expect(sections.map((s) => s.source)).toEqual(["keyword", "structural"]);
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
