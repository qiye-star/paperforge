import { describe, expect, it } from "vitest";
import { scanQuestionAnchors } from "./questionAnchors";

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
});
