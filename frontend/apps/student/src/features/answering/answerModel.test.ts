import { describe, expect, it } from "vitest";

import {
  countBlanks,
  formatBytes,
  formatCountdown,
  groupByType,
  isAnswered,
  joinBlanks,
  nextImageIndex,
  photosAllowed,
  splitBlanks,
} from "./answerModel";
import { makeItem } from "./testFixtures";

describe("填空多空", () => {
  it("按题干数空：下划线、空括号各算一空，数不出来按 1 空", () => {
    expect(countBlanks("k = ____，b = ____。")).toBe(2);
    expect(countBlanks("最简分数是（　　）")).toBe(1);
    expect(countBlanks("写出 x 的值")).toBe(1);
  });

  it("拆合：位置保留，全空时不留分隔符", () => {
    expect(joinBlanks(["2", ""])).toBe("2；");
    expect(joinBlanks(["", ""])).toBe("");
    expect(splitBlanks("2；", 2)).toEqual(["2", ""]);
    expect(splitBlanks("", 3)).toEqual(["", "", ""]);
    expect(splitBlanks("a；b；c", 2)).toEqual(["a", "b；c"]);
    expect(splitBlanks("整串", 1)).toEqual(["整串"]);
  });
  it("多空时单空里的全角分号换成半角，拼接后再拆不串位；一空时原样", () => {
    const joined = joinBlanks(["x=1；y=2", "3"]);
    expect(joined).toBe("x=1;y=2；3");
    expect(splitBlanks(joined, 2)).toEqual(["x=1;y=2", "3"]);
    expect(joinBlanks(["a；b"])).toBe("a；b");
  });
});

describe("是否已答", () => {
  it("选项、文字（任一空）、照片任一有内容就算答了；只有分隔符不算", () => {
    expect(isAnswered({ choiceKeys: ["A"], text: "" }, [])).toBe(true);
    expect(isAnswered({ choiceKeys: [], text: "；" }, [])).toBe(false);
    expect(isAnswered({ choiceKeys: [], text: "；3" }, [])).toBe(true);
    expect(isAnswered({ choiceKeys: [], text: "" }, [{ key: "k", url: "u" }])).toBe(true);
    expect(isAnswered(undefined, [])).toBe(false);
  });
});

describe("答题卡分组与作答方式", () => {
  it("按题型分组，组的顺序照第一次出现", () => {
    const items = [
      makeItem({ questionId: "a", type: "single" }),
      makeItem({ questionId: "b", type: "fill" }),
      makeItem({ questionId: "c", type: "single" }),
    ];
    expect(groupByType(items).map((section) => [section.label, section.indexes])).toEqual([
      ["单选题", [0, 2]],
      ["填空题", [1]],
    ]);
  });

  it("拍照区：online 不给；photo 每题都给；both 只给填空与解答", () => {
    expect(photosAllowed("online", "answer")).toBe(false);
    expect(photosAllowed("photo", "single")).toBe(true);
    expect(photosAllowed("both", "single")).toBe(false);
    expect(photosAllowed("both", "answer")).toBe(true);
  });
});

describe("照片序号与说法", () => {
  it("取最小的没用过的序号（删掉中间一张后不撞 key）", () => {
    expect(nextImageIndex([])).toBe(0);
    expect(nextImageIndex(["submissions/s/q/0.jpg", "submissions/s/q/2.jpg"])).toBe(1);
    expect(nextImageIndex(["submissions/s/q/0.jpg"], [1])).toBe(2);
  });

  it("体积与倒计时", () => {
    expect(formatBytes(3.8 * 1024 * 1024)).toBe("3.8 MB");
    expect(formatBytes(612 * 1024)).toBe("612 KB");
    expect(formatCountdown(5 * 3600_000 + 12 * 60_000 + 8_000)).toBe("5:12:08");
    expect(formatCountdown(50 * 3600_000)).toBe("2 天 2 小时");
    expect(formatCountdown(0)).toBeNull();
  });
});
