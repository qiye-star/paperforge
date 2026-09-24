import { describe, expect, it } from "vitest";
import { reconstructReadingOrder, reconstructReadingOrderDetailed, type TextItemLike } from "./readingOrder";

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

  it("剔除页眉短文本，但不误杀页边距附近的正常长文本", () => {
    const shortHeader = item("拣题", 280, 830); // 顶部 5%（>= 799.9）以内，且很短
    const longNearTop = item("这是一段位于页面上方但内容较长的正文标题文字", 100, 810);
    const ordered = reconstructReadingOrder([shortHeader, longNearTop], PAGE);
    expect(ordered).not.toContain("拣题");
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
