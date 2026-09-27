import { describe, expect, it } from "vitest";
import {
  isPageNumberLine,
  reconstructReadingOrder,
  reconstructReadingOrderDetailed,
  removeRepeatedPageFurniture,
  type ReadingOrderPage,
  type TextItemLike,
} from "./readingOrder";

/** 构造一个最小 TextItem：只关心 (x, y) 与字号（用于聚类容差），字号默认 12pt。 */
function item(str: string, x: number, y: number, fontSize = 12): TextItemLike {
  return { str, transform: [1, 0, 0, fontSize, x, y], width: str.length * fontSize * 0.5, height: fontSize };
}

const PAGE = { pageWidth: 595, pageHeight: 842 };

describe("reconstructReadingOrder", () => {
  it("单行文字原样拼接", () => {
    const items = [item("已知", 100, 700), item("函数", 130, 700), item("f(x)", 160, 700)];
    expect(reconstructReadingOrder(items, PAGE)).toBe("已知函数f(x)");
  });

  it("多行按 y 降序（从上到下）排列，行内按 x 升序", () => {
    const items = [item("第一行", 100, 700), item("续", 200, 700), item("第二行", 100, 650)];
    expect(reconstructReadingOrder(items, PAGE)).toBe("第一行续\n第二行");
  });

  it("y 差在字号容差内的 items 归为同一行", () => {
    // 字号 12，容差 = 12 * 0.5 = 6；y 差 3 应该仍算同一行（下标/上标场景）。
    const items = [item("H", 100, 700, 12), item("2", 106, 697, 8), item("O", 112, 700, 12)];
    expect(reconstructReadingOrder(items, PAGE)).toBe("H2O");
  });

  it("y 差超过容差的 items 归为不同行", () => {
    const items = [item("上一行", 100, 700, 12), item("下一行", 100, 680, 12)];
    expect(reconstructReadingOrder(items, PAGE)).toBe("上一行\n下一行");
  });

  it("剔除页脚形如「1 / 25」的短文本", () => {
    const items = [
      item("正文第一行", 100, 400),
      item("1 / 25", 280, 20), // 页面高 842，20 落在底部 5%（<= 42.1）以内
    ];
    expect(reconstructReadingOrder(items, PAGE)).toBe("正文第一行");
  });

  it("10d：边距里的短正文不再被扔掉——单页上看不出它是不是页眉，交给整卷的重复判定", () => {
    const shortNearTop = item("拣题", 280, 830); // 顶部 5%（>= 799.9）以内，且很短
    const longNearTop = item("这是一段位于页面上方但内容较长的正文标题文字", 100, 810);
    const ordered = reconstructReadingOrder([shortNearTop, longNearTop], PAGE);
    expect(ordered).toContain("拣题");
    expect(ordered).toContain("这是一段位于页面上方但内容较长的正文标题文字");
  });

  it("检测到分栏时先输出左栏、再输出右栏，各自保持从上到下", () => {
    // 页宽 595，左栏起始 x≈80，右栏起始 x≈340——间隙 260 远超过 595*0.08=47.6 的门槛。
    const items = [
      item("左上", 80, 700),
      item("左下", 80, 650),
      item("右上", 340, 700),
      item("右下", 340, 650),
    ];
    expect(reconstructReadingOrder(items, PAGE)).toBe("左上\n左下\n右上\n右下");
  });

  it("单条行带内部偶然出现大间距不足以判定为分栏——需要多条行带重复出现同一道缺口", () => {
    // 只有一条行带（y=700）内部间隙超过门槛，第二行（y=650）没有对应的缺口——
    // 不构成"多条行带重复出现同一栏间隙"的证据，应当仍按单栏、原样拼接整行处理。
    const items = [item("左", 80, 700), item("右", 400, 700), item("正常的第二行", 80, 650)];
    expect(reconstructReadingOrder(items, PAGE)).toBe("左右\n正常的第二行");
  });

  it("没有明显间隙时不分栏，按整页 y 顺序输出", () => {
    // 起始 x 挨得很近（80 与 100），间隙 20 远小于分栏门槛 47.6。
    const items = [item("行一左", 80, 700), item("行一右", 300, 700), item("行二", 100, 650)];
    expect(reconstructReadingOrder(items, PAGE)).toBe("行一左行一右\n行二");
  });

  it("真实样例（08b 第二阶段基准测试，2022答案.pdf 多页实测）：单栏正文里少数行带偶然" +
    "达到分栏次数门槛也不能整页分栏——必须同时满足占比门槛", () => {
    // 真实数据实测：120 页纯单栏真实答案卷里，最坏情形也只有 44% 的行带凑巧出现过一次
    // 宽间距（分散在页面各处、split 点本身也彼此不接近）——如果分栏判定只看"次数 >= 2"，
    // 这些页面会被整页误判成两栏，导致互不相干的两道题内容被从物理上完全不相关的位置
    // 拼接到一起（真实症状：某道数学题的题干被从中间截断，中间插入了另一道无关题目的
    // 解析文字）。这里构造 10 条行带、其中 3 条（30%，低于 50% 门槛）各自偶然出现一次
    // 宽间距，且间距位置互不相同（模拟真实噪声，不是同一道缺口反复出现）——正确行为是
    // 仍判定单栏，按 y 顺序原样逐行拼接，不产出"先左栏、再右栏"的重排。
    const items = [
      item("行1", 80, 750),
      item("行2A", 80, 700),
      item("行2B", 260, 700),
      item("行3", 80, 650),
      item("行4", 80, 600),
      item("行5A", 80, 550),
      item("行5B", 400, 550),
      item("行6", 80, 500),
      item("行7", 80, 450),
      item("行8", 80, 400),
      item("行9A", 80, 350),
      item("行9B", 330, 350),
      item("行10", 80, 300),
    ];
    expect(reconstructReadingOrder(items, PAGE)).toBe(
      ["行1", "行2A行2B", "行3", "行4", "行5A行5B", "行6", "行7", "行8", "行9A行9B", "行10"].join("\n"),
    );
  });

  it("空输入返回空字符串", () => {
    expect(reconstructReadingOrder([], PAGE)).toBe("");
  });

  it("剔除控制字符（真实数据：2020答案.pdf p13 用不可见字形当复选框占位符，读出 NUL）", () => {
    const NUL = String.fromCharCode(0);
    const items = [item(`${NUL}${NUL}A.A`, 80, 700), item("正常文本", 80, 650)];
    const ordered = reconstructReadingOrder(items, PAGE);
    expect(ordered).toBe("A.A\n正常文本");
    expect(ordered).not.toContain(NUL);
  });

  it("整个 item 都是控制字符时按纯空白处理，不产出空段落", () => {
    const NUL = String.fromCharCode(0);
    const items = [item("正文", 100, 700), item(NUL, 200, 700), item("continue", 250, 700)];
    expect(reconstructReadingOrder(items, PAGE)).toBe("正文continue");
  });

  it("忽略纯空白 item（pdf.js 偶尔会输出空 str 的定位项）", () => {
    const items = [item("正文", 100, 700), item("   ", 200, 700), item("continue", 250, 700)];
    expect(reconstructReadingOrder(items, PAGE)).toBe("正文continue");
  });
});

describe("reconstructReadingOrderDetailed——08b 第二阶段：位置信息不再被丢弃", () => {
  it(".text 与 reconstructReadingOrder() 的返回值逐字节相同（不变量）", () => {
    const items = [item("第一行", 100, 700), item("第二行", 100, 650)];
    expect(reconstructReadingOrderDetailed(items, PAGE).text).toBe(reconstructReadingOrder(items, PAGE));
  });

  it("单栏场景：每行的 y/xStart/xEnd（0-100 百分比，原点左上）与 startOffset 都正确", () => {
    const items = [item("第一行", 100, 700), item("续", 200, 700), item("第二行", 100, 650)];
    const { text, lines } = reconstructReadingOrderDetailed(items, PAGE);
    expect(text).toBe("第一行续\n第二行");
    expect(lines).toHaveLength(2);
    // pt → 百分比：x=100/595*100，y=(842-700)/842*100（原点左下 → 左上，见 coords.ts）。
    expect(lines[0]?.y).toBeCloseTo((1 - 700 / PAGE.pageHeight) * 100);
    expect(lines[0]?.xStart).toBeCloseTo((100 / PAGE.pageWidth) * 100);
    expect(lines[0]?.startOffset).toBe(0);
    expect(lines[0]?.xEnd).toBeGreaterThan(lines[0]?.xStart ?? 0); // 覆盖到"续"这个 item 的右边界
    expect(lines[1]?.y).toBeCloseTo((1 - 650 / PAGE.pageHeight) * 100);
    expect(lines[1]?.startOffset).toBe(text.indexOf("第二行"));
  });

  it("两栏场景：左右栏各自的行都带正确的位置信息，startOffset 随最终阅读顺序单调递增", () => {
    const items = [item("左上", 80, 700), item("左下", 80, 650), item("右上", 340, 700), item("右下", 340, 650)];
    const { text, lines } = reconstructReadingOrderDetailed(items, PAGE);
    expect(text).toBe("左上\n左下\n右上\n右下");
    expect(lines.map((l) => l.text)).toEqual(["左上", "左下", "右上", "右下"]);
    expect(lines.map((l) => l.startOffset)).toEqual([0, 3, 6, 9]);
    expect(lines[0]?.xStart).toBeCloseTo((80 / PAGE.pageWidth) * 100);
    expect(lines[2]?.xStart).toBeCloseTo((340 / PAGE.pageWidth) * 100);
  });

  it("页眉页脚被剔除时，lines 与 text 的行数保持一致（不会一个剔了一个没剔）", () => {
    const items = [item("正文第一行", 100, 400), item("1 / 25", 280, 20)];
    const { text, lines } = reconstructReadingOrderDetailed(items, PAGE);
    expect(text).toBe("正文第一行");
    expect(lines).toHaveLength(1);
    expect(lines[0]?.text).toBe("正文第一行");
  });

  it("空输入返回空 lines 数组", () => {
    expect(reconstructReadingOrderDetailed([], PAGE)).toEqual({ text: "", lines: [] });
  });
});

describe("reconstructReadingOrderDetailed——10d §1.1：行顶/行底与所在栏", () => {
  /** pt（原点左下）→ 百分比（原点左上）的 y，与 coords.ts 同一公式。 */
  const pctY = (yPt: number) => ((PAGE.pageHeight - yPt) / PAGE.pageHeight) * 100;

  it("行顶 = 基线 + 0.86 倍字高、行底 = 基线 - 0.2 倍字高，换成百分比后 yTop < y < yBottom", () => {
    const { lines } = reconstructReadingOrderDetailed([item("第一行", 100, 700, 10)], PAGE);
    const line = lines[0];
    expect(line?.yTop).toBeCloseTo(pctY(700 + 10 * 0.86));
    expect(line?.yBottom).toBeCloseTo(pctY(700 - 10 * 0.2));
    expect(line?.yTop ?? 0).toBeLessThan(line?.y ?? 0);
    expect(line?.y ?? 0).toBeLessThan(line?.yBottom ?? 0);
  });

  it("同一行里字号不同：行顶取最高的字形上沿，行底取最低的字形下沿", () => {
    // 大字（16pt，基线 700）与同一行带里的小字（8pt，基线 697，下标）。
    const { lines } = reconstructReadingOrderDetailed([item("大", 100, 700, 16), item("小", 120, 697, 8)], PAGE);
    expect(lines).toHaveLength(1);
    expect(lines[0]?.yTop).toBeCloseTo(pctY(700 + 16 * 0.86));
    expect(lines[0]?.yBottom).toBeCloseTo(pctY(Math.min(700 - 16 * 0.2, 697 - 8 * 0.2)));
  });

  it("TextItem.height 为 0 时退回变换矩阵推出的字号", () => {
    const zeroHeight: TextItemLike = { str: "行", transform: [1, 0, 0, 12, 100, 700], width: 6, height: 0 };
    const { lines } = reconstructReadingOrderDetailed([zeroHeight], PAGE);
    expect(lines[0]?.yTop).toBeCloseTo(pctY(700 + 12 * 0.86));
  });

  it("单栏页：所在栏恒为 0~100", () => {
    const { lines } = reconstructReadingOrderDetailed([item("第一行", 100, 700), item("第二行", 100, 650)], PAGE);
    expect(lines.map((l) => [l.columnXStart, l.columnXEnd])).toEqual([
      [0, 100],
      [0, 100],
    ]);
  });

  it("两栏页：左栏的行落在 0~分栏点，右栏的行落在分栏点~100", () => {
    const items = [item("左上", 80, 700), item("左下", 80, 650), item("右上", 340, 700), item("右下", 340, 650)];
    const { lines } = reconstructReadingOrderDetailed(items, PAGE);
    // 分栏点 = 两段起点的中点 (80+340)/2 = 210pt。
    const split = (210 / PAGE.pageWidth) * 100;
    for (const line of lines.slice(0, 2)) {
      expect(line.columnXStart).toBe(0);
      expect(line.columnXEnd).toBeCloseTo(split);
    }
    for (const line of lines.slice(2)) {
      expect(line.columnXStart).toBeCloseTo(split);
      expect(line.columnXEnd).toBeCloseTo(100);
    }
  });
});

describe("页眉页脚（10d）：逐页只认页码形状，整卷再剔重复行", () => {
  const H = PAGE.pageHeight;

  it("真卷里被旧规则误删的边距正文全部保留（2021答案 第 7 页页首「B.dog」、各卷的标签/分值/答案行）", () => {
    // 2021答案 第 7 页实测：「B.dog」基线 y=802.39pt（页高 841.92，落在顶部 5% 里）。
    const items = [item("B.dog", 83, 802.39), item("C.mouse", 83, 786.6), item("D.rabbit", 83, 771.4)];
    expect(reconstructReadingOrder(items, { pageWidth: 595, pageHeight: 841.92 })).toBe("B.dog\nC.mouse\nD.rabbit");
    for (const text of ["正确答案:", "答案解析：", "分值3分", "A", "C.C", "D.食物短缺", "一位小数）"]) {
      expect(isPageNumberLine(text, H * 0.97, H)).toBe(false);
      expect(isPageNumberLine(text, H * 0.03, H)).toBe(false);
    }
  });

  it("边距里整行是页码形状的照样剔除：「1 / 25」「第 3 页」「第3页 共25页」「- 3 -」「Page 3 of 25」", () => {
    for (const text of ["1 / 25", "1／25", "第 3 页", "第3页 共25页", "第3页/共25页", "共25页 第3页", "- 3 -", "— 3 —", "Page 3", "Page 3 of 25"]) {
      expect(isPageNumberLine(text, H * 0.02, H)).toBe(true);
      expect(isPageNumberLine(text, H * 0.98, H)).toBe(true);
    }
    const items = [item("正文", 100, 400), item("第3页 共25页", 260, 20), item("- 3 -", 280, 830)];
    expect(reconstructReadingOrder(items, PAGE)).toBe("正文");
  });

  it("单独的数字只在页面最底部才算页码；页码形状不在边距里时不剔除（正文里的「1/2」答案行）", () => {
    expect(isPageNumberLine("3", H * 0.02, H)).toBe(true);
    expect(isPageNumberLine("3", H * 0.98, H)).toBe(false);
    expect(isPageNumberLine("1/2", H * 0.5, H)).toBe(false);
    expect(isPageNumberLine("第 3 页", H * 0.5, H)).toBe(false);
  });

  /** 一页只有给定的几行（行顶百分比），`startOffset` 按行拼接算好。 */
  function page(pageNumber: number, rows: readonly [string, number][]): ReadingOrderPage {
    let offset = 0;
    const lines = rows.map(([text, top]) => {
      const line = { text, y: top + 1, xStart: 10, xEnd: 90, startOffset: offset, yTop: top, yBottom: top + 1.3, columnXStart: 0, columnXEnd: 100 };
      offset += text.length + 1;
      return line;
    });
    return { pageNumber, text: rows.map(([text]) => text).join("\n"), lines };
  }

  it("每页同一高度的「N/27」页码（2024答案 91.3% 处）与跑页眉整卷剔除，并重算偏移量", () => {
    const pages = [1, 2, 3, 4].map((n) =>
      page(n, [
        ["2024年武汉外国语学校初中部招生机考试题", 3],
        [`${n}.第${n}题题干`, 20],
        [`${n}/27`, 91.32],
      ]),
    );
    const { pages: cleaned, removed } = removeRepeatedPageFurniture(pages);
    expect(removed.map((r) => r.text)).toEqual([
      "2024年武汉外国语学校初中部招生机考试题",
      "1/27",
      "2024年武汉外国语学校初中部招生机考试题",
      "2/27",
      "2024年武汉外国语学校初中部招生机考试题",
      "3/27",
      "2024年武汉外国语学校初中部招生机考试题",
      "4/27",
    ]);
    expect(cleaned[1]?.text).toBe("2.第2题题干");
    expect(cleaned[1]?.lines.map((l) => [l.text, l.startOffset])).toEqual([["2.第2题题干", 0]]);
  });

  it("只在 2 页同一高度重复的正文不剔（2023答案 第 10、11 页页首的两条材料说明、各卷的「分值N分」）", () => {
    // 其余各页同一位置上是各不相同的正文（去掉数字后也不同），只有这两对在 2 页上撞到一起。
    const filler = "甲乙丙丁戊己庚辛壬癸";
    const pages = Array.from({ length: 10 }, (_, i) =>
      page(i + 1, [
        [
          i === 8
            ? "Read the following passage and choose the best answer to Question 25-27."
            : i === 9
              ? "Read the following passage and choose the best answer to Question 28-30."
              : `${filler[i]}题题干`,
          3.66,
        ],
        [i === 4 ? "分值3分" : i === 5 ? "分值4分" : `${filler[i]}题的解析`, 95],
      ]),
    );
    const { pages: cleaned, removed } = removeRepeatedPageFurniture(pages);
    expect(removed).toEqual([]);
    expect(cleaned).toEqual(pages);
  });

  it("只差数字的正文（题号恰好等于页码）落在各页同一高度也不剔——去掉数字后剩的不是页码用字", () => {
    const pages = [1, 2, 3, 4].map((n) => page(n, [[`${n}.第${n}题题干`, 5], [`第 ${n} 页 共 4 页`, 95]]));
    const { removed } = removeRepeatedPageFurniture(pages);
    expect(removed.map((r) => r.text)).toEqual(["第 1 页 共 4 页", "第 2 页 共 4 页", "第 3 页 共 4 页", "第 4 页 共 4 页"]);
  });

  it("出现在半数以上页、但不在页面上下外缘的重复行也不剔（正文区的版式巧合）", () => {
    const pages = [1, 2, 3, 4].map((n) => page(n, [["正确答案:", 50]]));
    expect(removeRepeatedPageFurniture(pages).removed).toEqual([]);
  });
});
