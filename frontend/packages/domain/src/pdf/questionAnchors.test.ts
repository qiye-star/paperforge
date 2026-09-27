import { describe, expect, it } from "vitest";
import { LOOSE_QUESTION_ANCHOR_RE, QUESTION_ANCHOR_RE, scanQuestionAnchors } from "./questionAnchors";

describe("scanQuestionAnchors", () => {
  it("按出现顺序返回题号与行首偏移量", () => {
    const text = ["1.第一题", "A.选项A", "2.第二题"].join("\n");
    const matches = scanQuestionAnchors(text);
    expect(matches.map((m) => m.number)).toEqual([1, 2]);
    expect(matches[0]?.offset).toBe(0);
    expect(matches[1]?.offset).toBe(text.indexOf("2.第二题"));
  });

  it("不误把小数「1.5 千克」认成题号锚点", () => {
    const text = "1.已知重量为1.5千克";
    expect(scanQuestionAnchors(text)).toHaveLength(1);
  });

  it("题号可以跨节重复出现——本函数不关心节，只管扫描整段文字", () => {
    const text = ["1.英语第一题", "1.数学第一题"].join("\n");
    expect(scanQuestionAnchors(text).map((m) => m.number)).toEqual([1, 1]);
  });

  it("没有任何锚点时返回空数组", () => {
    expect(scanQuestionAnchors("普通文字，没有题号")).toEqual([]);
  });

  it("rawNumber 保留原始字符串", () => {
    const [match] = scanQuestionAnchors("07.题干");
    expect(match?.rawNumber).toBe("07");
    expect(match?.number).toBe(7);
  });

  it("真实样例（2020答案.pdf 第 13 页实测）：题干以年份开头也不能漏识别成题号", () => {
    // 08b 第二阶段真实基准测试发现：题号后面紧跟数字本来是用来排除「1.5 千克」这类
    // 小数的，但恰好也会把「19.2020年4月30日……」这道真实存在的题目整个漏掉——年份
    // 恒定 4 位，小数在真实数据里从未超过 2 位，用长度区分。
    const text = ["18.上一题", "19.2020年4月30日，嫦娥四号着陆器……", "20.下一题"].join("\n");
    expect(scanQuestionAnchors(text).map((m) => m.number)).toEqual([18, 19, 20]);
  });

  it("真实样例（2022答案.pdf 第 1 页实测）：英语卷「1. How…」点后带空格也是题号", () => {
    const text = [
      "1. How long has it been since Hong Kong's return to the motherland? ()",
      "A. 20 years",
      "2. Which city is the first \"Double Olympic City\" in the world? ()分值1分",
      "3.Which season has nothing to do with the following pictures? ()",
      "4.　（全角空格）下列说法正确的是",
    ].join("\n");
    expect(scanQuestionAnchors(text).map((m) => m.number)).toEqual([1, 2, 3, 4]);
  });

  it("真实样例（2022答案.pdf 第 7、12 页实测）：全角句点与下划线开头的填空题", () => {
    const text = ["16．What can you see in the butterfly exhibition ? ()", "25._________分值2分", "26. ___________分值2分"].join(
      "\n",
    );
    expect(scanQuestionAnchors(text).map((m) => m.number)).toEqual([16, 25, 26]);
    expect(scanQuestionAnchors("1．5 千克")).toEqual([]);
  });

  it("真实样例（2020~2023 答案卷实测）：引号、书名号、圈码、破折号、重复句点开头的题干", () => {
    const text = [
      "1.“轻风细柳，淡月梅花”是一副四字对联。",
      "3.《看戏》片段:从她的优雅的“水袖”中",
      "17.①有了窗子,内外就发生交流。",
      "25.---Come on. Come on. _________.",
      "14..兔子和狐狸比赛，狐狸每次跳4米",
      "18.‘及’的意思",
    ].join("\n");
    expect(scanQuestionAnchors(text).map((m) => m.number)).toEqual([1, 3, 17, 25, 14, 18]);
  });

  it("题号写重的「1.1.下列…」算锚点（2021答案 数学第 1 题）；两段数字不同或后面接数字的仍不算", () => {
    expect(scanQuestionAnchors("1.1.下列小数中，最大的是（）").map((m) => m.number)).toEqual([1]);
    expect(scanQuestionAnchors("12.12.下列说法").map((m) => m.number)).toEqual([12]);
    expect(scanQuestionAnchors("1.2.下列说法")).toEqual([]);
    expect(scanQuestionAnchors("1.1千克的物体")).toEqual([]);
    const [match] = scanQuestionAnchors("1.1.下列小数中");
    expect(match?.rawNumber).toBe("1");
  });

  it("点后有空格但后面是数字的仍不是题号（「1. 5 千克」）", () => {
    expect(scanQuestionAnchors(["1.第一题", "1. 5 千克的物体"].join("\n")).map((m) => m.number)).toEqual([1]);
  });
});

describe("LOOSE_QUESTION_ANCHOR_RE——10d §1.1「形似题号」的宽松模式", () => {
  it("行首 1~2 位数字 + 可选空白 + 半角点/全角点/顿号就算形似，不管后面接什么", () => {
    for (const line of ["1.1.下列小数中，最大的是（）", "20.4个男生t分钟搬了9箱橙子", "3 、第三题", "12．5 千克", "7."]) {
      expect(LOOSE_QUESTION_ANCHOR_RE.test(line)).toBe(true);
    }
    expect(LOOSE_QUESTION_ANCHOR_RE.exec("20.4个男生")?.[1]).toBe("20");
  });

  it("三位数、非行首、字母选项都不算形似", () => {
    for (const line of ["123.下列", "A.选项", "分值2分", "第1.题", " 1.前面有空格"]) {
      expect(LOOSE_QUESTION_ANCHOR_RE.test(line)).toBe(false);
    }
  });

  it("真卷里被锚点规则拒掉的一行（2021答案/试卷实测）宽松模式能认出来", () => {
    for (const line of ["20.4个男生t分钟搬了9箱橙子"]) {
      expect(QUESTION_ANCHOR_RE.test(line)).toBe(false);
      expect(LOOSE_QUESTION_ANCHOR_RE.test(line)).toBe(true);
    }
  });
});
