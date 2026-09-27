import { describe, expect, it } from "vitest";
import {
  lineSpansForPage,
  parseQuestions,
  parseQuestionsDetailed,
  type LineSpan,
  type PageBreak,
  type QuestionPartSpan,
} from "./parseQuestions";
import { parseSections, type ParsedSection } from "./parseSections";

function parse(text: string) {
  return parseQuestions(text, parseSections(text));
}

describe("题型判定（inferQuestionType，08b 文档未规定规则，本模块自己的合理扩展）", () => {
  it("没有选项——归为 answer（填空/解答统一走这个类型，crossvalidate 对它用文本比较）", () => {
    const text = ["1.请计算 1+1 的值", "正确答案:2"].join("\n");
    expect(parse(text)[0]?.type).toBe("answer");
  });

  it("有选项、答案只有 1 个字母——单选", () => {
    const text = ["1.题干", "A.选项A", "B.选项B", "正确答案:A"].join("\n");
    expect(parse(text)[0]?.type).toBe("single");
  });

  it("有选项、答案有 2 个及以上不同字母——多选", () => {
    const text = ["1.题干", "A.选项A", "B.选项B", "C.选项C", "正确答案:AC"].join("\n");
    expect(parse(text)[0]?.type).toBe("multiple");
  });

  it("有选项但答案未知（纯试卷）——默认单选，不是多选", () => {
    const text = ["1.题干", "A.选项A", "B.选项B"].join("\n");
    expect(parse(text)[0]?.type).toBe("single");
  });

  it("答案字母重复不重复计数——「AA」算 1 个不同字母，仍是单选", () => {
    const text = ["1.题干", "A.选项A", "正确答案:AA"].join("\n");
    expect(parse(text)[0]?.type).toBe("single");
  });
});

describe("parseQuestions", () => {
  it("识别题号、题干、选项、答案、解析、分值", () => {
    const text = [
      "【正式题目】",
      "1.已知函数f(x)=2x+1",
      "A.选项A",
      "B.选项B",
      "分值3分",
      "正确答案:A",
      "答案解析:代入即可得A。",
    ].join("\n");
    const [q] = parse(text);
    expect(q).toMatchObject({
      sectionLabel: "正式题目",
      number: "1",
      type: "single",
      stem: "已知函数f(x)=2x+1",
      options: [
        { key: "A", content: "选项A" },
        { key: "B", content: "选项B" },
      ],
      answer: "A",
      analysis: "代入即可得A。",
      score: 3,
      answerSource: "original",
    });
  });

  it("英语卷「1. How…」切成独立的题，题干不带前导空格（2022答案.pdf 第 1 页实测）", () => {
    const text = [
      "【英语部分】",
      "1. How long has it been since Hong Kong's return to the motherland? ()",
      "A. 20 years",
      "B. 25 years",
      "2. Which city is the first \"Double Olympic City\" in the world? ()分值1分",
      "A. Tokyo",
      "B. Beijing",
    ].join("\n");
    const questions = parse(text);
    expect(questions.map((q) => [q.number, q.stem.slice(0, 8)])).toEqual([
      ["1", "How long"],
      ["2", "Which ci"],
    ]);
  });

  it("小数分值「分值0.5分」照样抽出来，且不残留在题干里（2023答案.pdf 第 1 页实测）", () => {
    const text = [
      "【英语部分】",
      "1. Which of the following places is the safest for us to swim? ( )",
      "分值0.5分",
      "正确答案:",
      "D",
    ].join("\n");
    const [q] = parse(text);
    expect(q?.score).toBe(0.5);
    expect(q?.stem).not.toContain("分值");
  });

  it("正确答案为空时从解析文字回抽——「故此题选A」", () => {
    const text = ["【正式题目】", "1.题干", "A.选项A", "正确答案:", "答案解析:分析过程，故此题选A。"].join("\n");
    const [q] = parse(text);
    expect(q?.answer).toBe("A");
    expect(q?.answerSource).toBe("inferred");
  });

  it("回抽正则按优先级依次尝试——「此题选B正确」", () => {
    const text = ["1.题干", "正确答案:", "答案解析:此题选B正确，理由如下。"].join("\n");
    const [q] = parse(text);
    expect(q?.answer).toBe("B");
    expect(q?.answerSource).toBe("inferred");
  });

  it("回抽「答案为 AD」这种多选形式", () => {
    const text = ["1.题干", "正确答案:", "答案解析:综合分析，答案为 AD。"].join("\n");
    const [q] = parse(text);
    expect(q?.answer).toBe("AD");
  });

  it("回抽「应该选 A」与「应选 A」两种写法（应该?选）", () => {
    const withoutGai = ["1.题干", "正确答案:", "答案解析:应选 C。"].join("\n");
    const withGai = ["1.题干", "正确答案:", "答案解析:应该选 C。"].join("\n");
    expect(parse(withoutGai)[0]?.answer).toBe("C");
    expect(parse(withGai)[0]?.answer).toBe("C");
  });

  it("真实样例（docs/rebuild/16 §1.4）：选项挤在同一行，答案要从解析回抽", () => {
    const text = [
      "【正式题目】",
      "5.Xiaoming has been away from home for three years. His mom sends him a mail",
      "with a kind of Chinese herb. What will be the herb that his mom sends? （）",
      "A. Chongcao  B. Danggui  C. Gouqi  D. Jinyinhua",
      "分值2分",
      "正确答案:",
      "答案解析：小明三年没有回家……B当归，故此题选B。",
    ].join("\n");
    const [q] = parse(text);
    expect(q?.number).toBe("5");
    expect(q?.stem).toBe(
      "Xiaoming has been away from home for three years. His mom sends him a mailwith a kind of Chinese herb. What will be the herb that his mom sends? （）",
    );
    expect(q?.options).toEqual([
      { key: "A", content: "Chongcao  " },
      { key: "B", content: "Danggui  " },
      { key: "C", content: "Gouqi  " },
      { key: "D", content: "Jinyinhua" },
    ]);
    expect(q?.score).toBe(2);
    expect(q?.answer).toBe("B");
    expect(q?.answerSource).toBe("inferred");
  });

  it("真实样例（2021答案.pdf 第 1 页第 3 题实测）：分值行出现在选项之前也不能丢选项", () => {
    // 08b 第二阶段真实基准测试发现：这道题的分值行紧跟在题干末尾的右括号后面，
    // 早于全部四个选项——分值不是恒在选项之后的假设在这份真实文档上不成立。
    const text = [
      "【正式题目】",
      "3.In 2021 we start the Fourteenth Five-Year Plan.Then the Eighth Five-Year Plan was from ________",
      "to _________.(",
      ")分值2分",
      "A.1991-1995",
      "B.1996-2000",
      "C.2001-2005",
      "D.2006-2010",
      "正确答案:",
      "A.1991-1995",
    ].join("\n");
    const [q] = parse(text);
    expect(q?.score).toBe(2);
    expect(q?.options).toEqual([
      { key: "A", content: "1991-1995" },
      { key: "B", content: "1996-2000" },
      { key: "C", content: "2001-2005" },
      { key: "D", content: "2006-2010" },
    ]);
    // 附带修复：分值行只挖掉匹配到的子串，不再整行丢弃，紧跟在分值前面的右括号
    // 现在也保留进了题干里，不再悬空丢失。
    expect(q?.stem).toBe(
      "In 2021 we start the Fourteenth Five-Year Plan.Then the Eighth Five-Year Plan was from ________to _________.()",
    );
  });

  it("真实样例（2022答案.pdf 第 18 页实测）：分值紧贴题干粘在同一行末尾也不能丢题干", () => {
    // 08b 第二阶段真实基准测试发现：这道题的题干与「分值3分」完全没有空格或换行分隔，
    // 挤在同一行——整行丢弃会让 stem 变成空字符串。
    const text = [
      "【正式题目】",
      "14.与这首现代诗意义接近的一项是()分值3分",
      "A.怀念起了童年的时光",
      "B.怀念起棉花糖的味道",
      "C.想起去年的暑假",
      "D.想起那年暑假外婆带我吃的刨冰。",
      "正确答案:",
      "A.怀念起了童年的时光",
    ].join("\n");
    const [q] = parse(text);
    expect(q?.stem).toBe("与这首现代诗意义接近的一项是()");
    expect(q?.score).toBe(3);
    expect(q?.options).toEqual([
      { key: "A", content: "怀念起了童年的时光" },
      { key: "B", content: "怀念起棉花糖的味道" },
      { key: "C", content: "想起去年的暑假" },
      { key: "D", content: "想起那年暑假外婆带我吃的刨冰。" },
    ]);
  });

  it("真实样例（2020/2023答案.pdf 实测超过 100 处）：选项挤在一行且中间完全没有空格", () => {
    // 早期版本要求选项字母前必须是行首或空白——这类真实数据（英语词汇单选题）选项
    // 之间没有任何分隔符，会导致只识别出 1 个杂糅了全部内容的假选项。
    const text = ["【正式题目】", "1.Which one is a plant part?( )", "A. rootsB. seedsC. flowersD. leaves"].join(
      "\n",
    );
    const [q] = parse(text);
    expect(q?.options).toEqual([
      { key: "A", content: "roots" },
      { key: "B", content: "seeds" },
      { key: "C", content: "flowers" },
      { key: "D", content: "leaves" },
    ]);
  });

  it("真实样例（2022/2024答案.pdf 实测）：纯字母枚举（几何点位/座位编号）不能误判成选项", () => {
    // 去掉选项锚点的"前面必须是行首或空白"限制后，需要另一条证据把这类真实反例
    // 挡在外面——「A、B、C、D」之间完全没有内容，跟真选项（字母后面必须跟着这个
    // 选项自己的内容）能可靠地区分开。
    const text = [
      "【正式题目】",
      "1.圆桌一共有8个座位，已经坐了A、B、C、D四个人，还有4个空位，其中E、F对面而坐。",
      "正确答案:略",
    ].join("\n");
    const [q] = parse(text);
    expect(q?.options).toEqual([]);
    expect(q?.stem).toBe("圆桌一共有8个座位，已经坐了A、B、C、D四个人，还有4个空位，其中E、F对面而坐。");
  });

  it("真实样例（2024答案.pdf 实测）：答案/解析用「【答案】」「【解析】」而不是「正确答案:」", () => {
    const text = [
      "1.他喝了 200()。",
      "A.克",
      "B.千克",
      "C.吨",
      "【答案】A",
      "【解析】生活常识",
    ].join("\n");
    const [q] = parse(text);
    expect(q?.answer).toBe("A");
    expect(q?.answerSource).toBe("original");
    expect(q?.analysis).toBe("生活常识");
  });

  it("不误把小数「1.5 千克」认成题号锚点", () => {
    const text = ["1.已知重量为1.5千克", "A.选项A"].join("\n");
    const questions = parse(text);
    expect(questions).toHaveLength(1);
    expect(questions[0]?.stem).toContain("1.5千克");
  });

  it("一节内多道题按题号出现顺序切分", () => {
    const text = ["1.第一题", "A.选项A", "2.第二题", "A.选项A"].join("\n");
    const questions = parse(text);
    expect(questions.map((q) => q.number)).toEqual(["1", "2"]);
    expect(questions[0]?.stem).toBe("第一题");
    expect(questions[1]?.stem).toBe("第二题");
  });

  it("非题目节整节跳过，不产出任何题目", () => {
    const text = ["【考情汇总】", "1.这不是真正的题目", "【正式题目】", "1.这才是真正的题目"].join("\n");
    const questions = parse(text);
    expect(questions).toHaveLength(1);
    expect(questions[0]?.stem).toBe("这才是真正的题目");
  });

  it("多个节各自独立编号，题号可以跨节重复", () => {
    const text = ["【英语部分】", "1.英语第一题", "【数学部分】", "1.数学第一题"].join("\n");
    const questions = parse(text);
    expect(questions).toHaveLength(2);
    expect(questions[0]).toMatchObject({ sectionLabel: "英语部分", number: "1" });
    expect(questions[1]).toMatchObject({ sectionLabel: "数学部分", number: "1" });
  });

  it("没有任何答案信息（纯试卷）时 answer 为空、answerSource 为 null", () => {
    const text = ["1.题干", "A.选项A", "B.选项B"].join("\n");
    const [q] = parse(text);
    expect(q?.answer).toBe("");
    expect(q?.answerSource).toBeNull();
  });

  it("没有分值标记时 score 为 null（如 2024 卷）", () => {
    const text = ["1.题干", "正确答案:A"].join("\n");
    const [q] = parse(text);
    expect(q?.score).toBeNull();
  });

  it("省略 pageBreaks 时，全部题目的 pageNumber 默认为第 1 页", () => {
    const text = ["1.第一题", "2.第二题"].join("\n");
    const questions = parse(text);
    expect(questions.map((q) => q.pageNumber)).toEqual([1, 1]);
  });

  it("传入 pageBreaks 时，按题号锚点的绝对偏移量归属到正确的页", () => {
    const page1 = "1.第一页的题\nA.选项A";
    const page2 = "2.第二页的题\nA.选项A";
    const fullText = [page1, page2].join("\n");
    const pageBreaks: PageBreak[] = [
      { pageNumber: 1, startOffset: 0 },
      { pageNumber: 2, startOffset: page1.length + 1 },
    ];
    const questions = parseQuestions(fullText, parseSections(fullText), pageBreaks);
    expect(questions.map((q) => q.pageNumber)).toEqual([1, 2]);
  });

  it("一道题跨页时，页码取题号锚点所在的那一页（题目开始的页）", () => {
    // 题号锚点在第 1 页，但题干续到第 2 页——阅读顺序文本已经把跨页内容拼在一起，
    // 页码应该反映"题目从哪一页开始"，不是"内容延伸到了哪一页"。
    const page1Text = "1.这道题的题干";
    const page2Text = "续接的题干内容\nA.选项A";
    const fullText = [page1Text, page2Text].join("\n");
    const pageBreaks: PageBreak[] = [
      { pageNumber: 1, startOffset: 0 },
      { pageNumber: 2, startOffset: page1Text.length + 1 },
    ];
    const [q] = parseQuestions(fullText, parseSections(fullText), pageBreaks);
    expect(q?.pageNumber).toBe(1);
    expect(q?.stem).toBe("这道题的题干续接的题干内容");
  });
});

describe("span——08b 第二阶段：题目的页内跨度，供 associateImages.ts 归属图片", () => {
  /** 给一段单页文本构造对应的 LineSpan[]——每行一个 span，y 从 700 开始递减，
   * 模拟真实 PDF「y 向上增长、从页面顶部往下读」的坐标系。 */
  function lineSpansFor(text: string, pageNumber = 1): LineSpan[] {
    const lines = text.split("\n");
    const spans: LineSpan[] = [];
    let offset = 0;
    let y = 700;
    for (const line of lines) {
      spans.push({ pageNumber, startOffset: offset, endOffset: offset + line.length, y, xStart: 80, xEnd: 500 });
      offset += line.length + 1;
      y -= 20;
    }
    return spans;
  }

  it("省略 lineSpans 时 span 恒为 null", () => {
    const text = "1.题干\nA.选项A";
    const [q] = parseQuestions(text, parseSections(text));
    expect(q?.span).toBeNull();
  });

  it("单行题目的 span 起点与终点落在同一行", () => {
    const text = "1.题干\nA.选项A";
    const [q] = parseQuestions(text, parseSections(text), undefined, lineSpansFor(text));
    expect(q?.span).toEqual({ pageNumberStart: 1, yStart: 700, pageNumberEnd: 1, yEnd: 680 });
  });

  it("多题时每道题的 span 只覆盖自己的行范围，不跨到下一题", () => {
    const text = ["1.第一题", "A.选项A", "2.第二题", "A.选项A"].join("\n");
    const [q1, q2] = parseQuestions(text, parseSections(text), undefined, lineSpansFor(text));
    expect(q1?.span).toEqual({ pageNumberStart: 1, yStart: 700, pageNumberEnd: 1, yEnd: 680 });
    expect(q2?.span).toEqual({ pageNumberStart: 1, yStart: 660, pageNumberEnd: 1, yEnd: 640 });
  });

  it("跨页题目的 span 起止页码不同", () => {
    const page1Text = "1.这道题的题干";
    const page2Text = "续接的题干内容\nA.选项A";
    const fullText = [page1Text, page2Text].join("\n");
    const pageBreaks: PageBreak[] = [
      { pageNumber: 1, startOffset: 0 },
      { pageNumber: 2, startOffset: page1Text.length + 1 },
    ];
    const lineSpans: LineSpan[] = [
      ...lineSpansFor(page1Text, 1),
      ...lineSpansFor(page2Text, 2).map((s) => ({
        ...s,
        startOffset: s.startOffset + page1Text.length + 1,
        endOffset: s.endOffset + page1Text.length + 1,
      })),
    ];
    const [q] = parseQuestions(fullText, parseSections(fullText), pageBreaks, lineSpans);
    expect(q?.span).toEqual({ pageNumberStart: 1, yStart: 700, pageNumberEnd: 2, yEnd: 680 });
  });
});

describe("spans——10d §1.1：逐页、逐段（题面 / 答案区）的题目框", () => {
  /** 一页文本的 LineSpan[]：第 i 行行顶 10+5i、行底 13+5i（百分比），x 20~60，单栏。
   * `pageStartOffset` 是这一页在整卷文本里的起点。 */
  function pageSpans(text: string, pageNumber: number, pageStartOffset = 0, overrides: Partial<LineSpan> = {}): LineSpan[] {
    const spans: LineSpan[] = [];
    let offset = pageStartOffset;
    text.split("\n").forEach((line, i) => {
      spans.push({
        pageNumber,
        startOffset: offset,
        endOffset: offset + line.length,
        y: 12 + 5 * i,
        yTop: 10 + 5 * i,
        yBottom: 13 + 5 * i,
        xStart: 20,
        xEnd: 60,
        columnXStart: 0,
        columnXEnd: 100,
        ...overrides,
      });
      offset += line.length + 1;
    });
    return spans;
  }

  function spansOf(text: string, lineSpans: LineSpan[], pageBreaks?: PageBreak[]): QuestionPartSpan[][] {
    return parseQuestions(text, parseSections(text), pageBreaks, lineSpans).map((q) => q.spans);
  }

  it("y 从首行行顶到末行行底（不是基线），x 取各行最小~最大，四周各留 0.6 / 0.8", () => {
    const text = ["1.题干第一行", "题干第二行", "A.选项A"].join("\n");
    const lineSpans = pageSpans(text, 1);
    // 第二行更宽：x 范围取并集。
    const second = lineSpans[1];
    if (second) {
      second.xStart = 15;
      second.xEnd = 70;
    }
    const [spans] = spansOf(text, lineSpans);
    expect(spans).toHaveLength(1);
    const bbox = spans?.[0]?.bbox;
    expect(spans?.[0]?.part).toBe("question");
    expect(spans?.[0]?.pageNumber).toBe(1);
    expect(bbox?.y).toBeCloseTo(10 - 0.6); // 首行行顶
    expect((bbox?.y ?? 0) + (bbox?.height ?? 0)).toBeCloseTo(23 + 0.6); // 末行（第 3 行）行底 13+5*2
    expect(bbox?.x).toBeCloseTo(15 - 0.8);
    expect((bbox?.x ?? 0) + (bbox?.width ?? 0)).toBeCloseTo(70 + 0.8);
  });

  it("留白后越界的框钳到 0~100", () => {
    const text = ["1.贴边的题"].join("\n");
    const lineSpans = pageSpans(text, 1, 0, { yTop: 0.2, yBottom: 99.8, xStart: 0.3, xEnd: 99.9 });
    const [spans] = spansOf(text, lineSpans);
    expect(spans?.[0]?.bbox).toEqual({ x: 0, y: 0, width: 100, height: 100 });
  });

  it("两栏页的框不越过所在栏（右边界钳到分栏点）", () => {
    const text = ["1.左栏的题", "A.选项A"].join("\n");
    const lineSpans = pageSpans(text, 1, 0, { xStart: 8, xEnd: 49.9, columnXStart: 0, columnXEnd: 50 });
    const [spans] = spansOf(text, lineSpans);
    const bbox = spans?.[0]?.bbox;
    expect(bbox?.x).toBeCloseTo(7.2);
    expect((bbox?.x ?? 0) + (bbox?.width ?? 0)).toBeCloseTo(50);
  });

  it("右栏的框左边界钳到分栏点", () => {
    const text = ["1.右栏的题"].join("\n");
    const lineSpans = pageSpans(text, 1, 0, { xStart: 50.2, xEnd: 90, columnXStart: 50, columnXEnd: 100 });
    const [spans] = spansOf(text, lineSpans);
    expect(spans?.[0]?.bbox.x).toBeCloseTo(50);
  });

  it("第一处「正确答案:」起算答案区，之前是题面；解析跟着答案区走", () => {
    const text = ["1.题干", "A.选项A", "B.选项B", "正确答案:A", "答案解析:故此题选A。"].join("\n");
    const [spans] = spansOf(text, pageSpans(text, 1));
    expect(spans?.map((s) => [s.pageNumber, s.part])).toEqual([
      [1, "question"],
      [1, "answer"],
    ]);
    // 题面：第 0~2 行，下沿延伸到同页下一个块（本题答案区，行顶 25）之前 0.4——盖住题干下方的图片；
    // 答案区：第 3~4 行。
    expect(spans?.[0]?.bbox.y).toBeCloseTo(9.4);
    expect((spans?.[0]?.bbox.y ?? 0) + (spans?.[0]?.bbox.height ?? 0)).toBeCloseTo(25 - 0.4);
    expect(spans?.[1]?.bbox.y).toBeCloseTo(24.4);
    expect((spans?.[1]?.bbox.y ?? 0) + (spans?.[1]?.bbox.height ?? 0)).toBeCloseTo(33.6);
  });

  it("锚点行自己带着答案标签时仍算题面（每道题至少一个题面框）", () => {
    const text = ["1.题干【答案】A", "【解析】略"].join("\n");
    const [spans] = spansOf(text, pageSpans(text, 1));
    // 锚点行不参与切分点查找；下一行的【解析】按「没有答案标签退到解析标签」切出答案区。
    expect(spans?.map((s) => s.part)).toEqual(["question", "answer"]);
  });

  it("「【答案】」同样是切分点（2024 卷写法）", () => {
    const text = ["1.题干", "【答案】B", "【解析】略"].join("\n");
    const [spans] = spansOf(text, pageSpans(text, 1));
    expect(spans?.map((s) => s.part)).toEqual(["question", "answer"]);
  });

  it("没有答案标签时退到第一处解析标签切分（2024答案 英语部分只有【解析】）", () => {
    for (const label of ["【解析】", "答案解析:"]) {
      const text = ["1.题干", "A.选项A", `${label}只有解析没有答案标签`, "解析第二行"].join("\n");
      const [spans] = spansOf(text, pageSpans(text, 1));
      expect(spans?.map((s) => s.part)).toEqual(["question", "answer"]);
      // 答案区从解析标签那一行（第 2 行，行顶 20）开始。
      expect(spans?.[1]?.bbox.y).toBeCloseTo(20 - 0.6);
    }
  });

  it("答案标签与解析标签都没有的题只有题面一段", () => {
    const text = ["1.题干", "A.选项A", "B.选项B"].join("\n");
    const [spans] = spansOf(text, pageSpans(text, 1));
    expect(spans?.map((s) => s.part)).toEqual(["question"]);
  });

  it("跨页题每页一条：题面跨 1~2 页、答案区在第 2 页，每个 (页, 段) 至多一条", () => {
    const page1Text = ["1.题干在第一页", "题干续一行"].join("\n");
    const page2Text = ["题干跨到第二页", "A.选项A", "正确答案:A", "答案解析:略"].join("\n");
    const fullText = [page1Text, page2Text].join("\n");
    const page2Start = page1Text.length + 1;
    const pageBreaks: PageBreak[] = [
      { pageNumber: 1, startOffset: 0 },
      { pageNumber: 2, startOffset: page2Start },
    ];
    const lineSpans = [...pageSpans(page1Text, 1), ...pageSpans(page2Text, 2, page2Start)];
    const [spans] = spansOf(fullText, lineSpans, pageBreaks);
    expect(spans?.map((s) => [s.pageNumber, s.part])).toEqual([
      [1, "question"],
      [2, "question"],
      [2, "answer"],
    ]);
    // 第 2 页的题面只框第 2 页自己的两行（行顶 10 起），下沿延伸到同页答案区（行顶 20）之前 0.4。
    expect(spans?.[1]?.bbox.y).toBeCloseTo(9.4);
    expect((spans?.[1]?.bbox.y ?? 0) + (spans?.[1]?.bbox.height ?? 0)).toBeCloseTo(20 - 0.4);
    // 第 1 页的题面是本页最后一块，没有「下一个块」可延伸，只框文字（第 1 行行底 18）。
    expect((spans?.[0]?.bbox.y ?? 0) + (spans?.[0]?.bbox.height ?? 0)).toBeCloseTo(18.6);
  });

  it("上一题的题面延伸到下一题行顶之前 0.4，与下一题的框只在留白里咬进 0.2", () => {
    const text = ["1.第一题", "A.选项A", "2.第二题", "A.选项A"].join("\n");
    const [first, second] = spansOf(text, pageSpans(text, 1));
    const a = first?.[0]?.bbox;
    const b = second?.[0]?.bbox;
    // 第二题行顶 20：第一题下沿 = 20 - 0.4，第二题上沿 = 20 - 0.6。
    expect((a?.y ?? 0) + (a?.height ?? 0)).toBeCloseTo(19.6);
    expect(b?.y).toBeCloseTo(19.4);
  });

  it("下一个块比本段现有下沿还高（两栏页右栏回到页顶）时不延伸", () => {
    const text = ["1.左栏的题", "2.右栏的题"].join("\n");
    const lineSpans: LineSpan[] = [
      { pageNumber: 1, startOffset: 0, endOffset: 6, y: 52, yTop: 50, yBottom: 53, xStart: 5, xEnd: 45 },
      { pageNumber: 1, startOffset: 7, endOffset: 13, y: 12, yTop: 10, yBottom: 13, xStart: 55, xEnd: 95 },
    ];
    const [first] = spansOf(text, lineSpans);
    expect((first?.[0]?.bbox.y ?? 0) + (first?.[0]?.bbox.height ?? 0)).toBeCloseTo(53.6);
  });

  it("08b 时代没有 yTop/yBottom 的 LineSpan 退回基线 y（旧调用方不报错）", () => {
    const text = ["1.题干", "A.选项A"].join("\n");
    const legacy: LineSpan[] = [
      { pageNumber: 1, startOffset: 0, endOffset: 4, y: 20, xStart: 10, xEnd: 50 },
      { pageNumber: 1, startOffset: 5, endOffset: 10, y: 25, xStart: 10, xEnd: 50 },
    ];
    const [spans] = spansOf(text, legacy);
    expect(spans?.[0]?.bbox.y).toBeCloseTo(19.4);
    expect((spans?.[0]?.bbox.y ?? 0) + (spans?.[0]?.bbox.height ?? 0)).toBeCloseTo(25.6);
  });

  it("省略 lineSpans 时 spans 恒为空数组，span 仍为 null", () => {
    const [q] = parseQuestions("1.题干\nA.选项A", parseSections("1.题干\nA.选项A"));
    expect(q?.spans).toEqual([]);
    expect(q?.span).toBeNull();
  });

  it("lineSpansForPage：页内偏移加上页起点，10d 的位置字段原样带过去", () => {
    const [span] = lineSpansForPage(3, 100, [
      { text: "一行字", y: 12, xStart: 5, xEnd: 40, startOffset: 7, yTop: 10, yBottom: 13, columnXStart: 0, columnXEnd: 50 },
    ]);
    expect(span).toEqual({
      pageNumber: 3,
      startOffset: 107,
      endOffset: 110,
      y: 12,
      xStart: 5,
      xEnd: 40,
      yTop: 10,
      yBottom: 13,
      columnXStart: 0,
      columnXEnd: 50,
    });
  });
});

describe("diagnostics——10d §1.1：疑似吞题 / 疑似漏识别题号", () => {
  function lineSpansFor(text: string, pageNumber = 1): LineSpan[] {
    const spans: LineSpan[] = [];
    let offset = 0;
    text.split("\n").forEach((line, i) => {
      spans.push({
        pageNumber,
        startOffset: offset,
        endOffset: offset + line.length,
        y: 12 + 5 * i,
        yTop: 10 + 5 * i,
        yBottom: 13 + 5 * i,
        xStart: 20,
        xEnd: 60,
      });
      offset += line.length + 1;
    });
    return spans;
  }

  function diagnose(text: string, withSpans = true) {
    return parseQuestionsDetailed(text, parseSections(text), undefined, withSpans ? lineSpansFor(text) : []).diagnostics;
  }

  it("swallowed_question：题块里第 2 个「正确答案:」报一次，位置是第 2 个答案标签那一行的行顶", () => {
    const text = [
      "【数学部分】",
      "19.第十九题",
      "正确答案:B",
      "答案解析:略",
      "20.4个男生搬橙子（锚点规则拒掉，被吞进 19 题）",
      "正确答案:A",
      "答案解析:略",
    ].join("\n");
    expect(diagnose(text)).toEqual([
      { kind: "swallowed_question", sectionLabel: "数学部分", number: "19", pageNumber: 1, y: 10 + 5 * 5, text: "正确答案:A" },
    ]);
  });

  it("同一题块吞了两道题（3 个答案标签）也只报一次", () => {
    const text = ["1.第一题", "正确答案:A", "2.1.被吞", "正确答案:B", "3.1.又被吞", "【答案】C"].join("\n");
    const diagnostics = diagnose(text);
    expect(diagnostics.filter((d) => d.kind === "swallowed_question")).toHaveLength(1);
    expect(diagnostics[0]?.number).toBe("1");
  });

  it("unrecognized_anchor：试卷（没有答案区）里行首形似题号却被拒的行", () => {
    const text = ["【数学部分】", "1.第一题", "A.选项A", "2.1.下列小数中，最大的是（）", "A.1.5"].join("\n");
    expect(diagnose(text)).toEqual([
      {
        kind: "unrecognized_anchor",
        sectionLabel: "数学部分",
        number: "2",
        pageNumber: 1,
        y: 10 + 5 * 3,
        text: "2.1.下列小数中，最大的是（）",
      },
    ]);
  });

  it("节里第一个锚点之前的形似行也要报（节首题的题号被拒）", () => {
    // 两段数字不同的「1.2.」仍被锚点规则拒掉（相同的「1.1.」是原卷把题号写重了，算锚点）。
    const text = ["【数学部分】", "1.2.下列小数中，最大的是（）", "2.第二题"].join("\n");
    expect(diagnose(text).map((d) => [d.kind, d.number])).toEqual([["unrecognized_anchor", "1"]]);
  });

  it("答案区 / 解析区里被锚点规则拒掉的「3.14」「2. 5 千克」不算；下一个锚点之后重新开始检查", () => {
    // 注意解析里的「1、先算」本身满足锚点规则，splitIntoBlocks 也会在那里切题——那不是诊断要管的。
    const text = [
      "1.第一题",
      "正确答案:",
      "3.14",
      "答案解析：",
      "1.5×2=3（先算面积）",
      "2. 5 千克再乘以单价",
      "2.第二题",
      "3.5千克的物体（题干里的形似行要报）",
    ].join("\n");
    const diagnostics = diagnose(text);
    expect(diagnostics.map((d) => [d.kind, d.number, d.text.slice(0, 6)])).toEqual([
      ["unrecognized_anchor", "3", "3.5千克的"],
    ]);
  });

  it("只有「答案解析」没有「正确答案」时，解析区同样排除", () => {
    const text = ["1.第一题", "答案解析:", "1. 5 千克"].join("\n");
    expect(diagnose(text)).toEqual([]);
  });

  it("非题目节（考情汇总）里的「1.」不扫", () => {
    const text = ["【考情汇总】", "1.1 本卷难度", "【数学部分】", "1.第一题"].join("\n");
    expect(diagnose(text)).toEqual([]);
  });

  it("text 去掉首尾空白后截断到 80 字（按字符）", () => {
    const long = `2.1.${"长".repeat(100)}`;
    const text = ["1.第一题", long].join("\n");
    const [diagnostic] = diagnose(text);
    expect(Array.from(diagnostic?.text ?? "")).toHaveLength(80);
    expect(diagnostic?.text.startsWith("2.1.长")).toBe(true);
  });

  it("没有 lineSpans 时页码按 pageBreaks 反查、y 为 0", () => {
    const page1 = "1.第一题";
    const page2 = "2.1.被拒";
    const fullText = [page1, page2].join("\n");
    const pageBreaks: PageBreak[] = [
      { pageNumber: 1, startOffset: 0 },
      { pageNumber: 2, startOffset: page1.length + 1 },
    ];
    const { diagnostics } = parseQuestionsDetailed(fullText, parseSections(fullText), pageBreaks);
    expect(diagnostics).toEqual([
      { kind: "unrecognized_anchor", sectionLabel: "default", number: "2", pageNumber: 2, y: 0, text: "2.1.被拒" },
    ]);
  });

  it("parseQuestionsDetailed().questions 与 parseQuestions() 逐项相同", () => {
    const text = ["1.第一题", "A.选项A", "正确答案:A", "2.第二题"].join("\n");
    const lineSpans = lineSpansFor(text);
    expect(parseQuestionsDetailed(text, parseSections(text), undefined, lineSpans).questions).toEqual(
      parseQuestions(text, parseSections(text), undefined, lineSpans),
    );
  });
});

describe("断词造成的假选项——10d 计划阶段 5（2023答案 实测原文）", () => {
  it("第 22 题「foo D.」（food.）不是选项 D：选项仍是 A~D，断词留在题干里", () => {
    const text = [
      "22.Why do people in the town of Stellenbosch use ducks? ( )①To interest visitors.",
      "②To keep the town safe.③To make some foo D.④To protect their grapes.",
      "A.②③B.①④C.①②D.③④分值3分",
    ].join("\n");
    const [q] = parse(text);
    expect(q?.options).toEqual([
      { key: "A", content: "②③" },
      { key: "B", content: "①④" },
      { key: "C", content: "①②" },
      { key: "D", content: "③④" },
    ]);
    expect(q?.stem).toContain("③To make some foo D.④To protect their grapes.");
  });

  it("第 29 题「nee D.」「har D.」（need. / hard.）：四个选项原样切出来，断词留在选项内容里", () => {
    const text = [
      "29.In this story, the wordkneadmeans _________ ( )",
      "A. nee D.B. want.C. press gently.D. punch har D.分值2分",
    ].join("\n");
    const [q] = parse(text);
    expect(q?.options).toEqual([
      { key: "A", content: "nee D." },
      { key: "B", content: "want." },
      { key: "C", content: "press gently." },
      { key: "D", content: "punch har D." },
    ]);
  });

  it("按字母顺序粘连的真选项（前面恰好是字母）不受影响：「A. rootsB. seedsC. flowersD. leaves」", () => {
    const text = ["1.When you eat green bean, which part of it do you eat?（）", "A. leavesB. seedsC. stemD. roots分值2分"].join(
      "\n",
    );
    expect(parse(text)[0]?.options.map((o) => [o.key, o.content])).toEqual([
      ["A", "leaves"],
      ["B", "seeds"],
      ["C", "stem"],
      ["D", "roots"],
    ]);
  });

  it("页边被剔掉一个选项（只剩 A/C/D、C 在行首）时，C 照样是选项", () => {
    const text = ["21.if you don't work hard, you will have a ____'s chance()", "A.cat", "C.mouse", "D.rabbit"].join("\n");
    expect(parse(text)[0]?.options.map((o) => o.key)).toEqual(["A", "C", "D"]);
  });
});

describe("materials——10d §三：阅读材料（版式与真卷 2023答案 实测一致：题面行高 1.61、答案区 1.32）", () => {
  interface Row {
    text: string;
    top: number;
    /** "q"：题面 / 材料字号（行高 1.61，左边界 8.7）；"a"：答案区字号（行高 1.32，左边界 10.4）。 */
    font?: "q" | "a";
    x?: number;
    page?: number;
  }

  function doc(rows: readonly Row[]): { text: string; pageBreaks: PageBreak[]; lineSpans: LineSpan[] } {
    const lineSpans: LineSpan[] = [];
    const pageBreaks: PageBreak[] = [];
    let offset = 0;
    rows.forEach((row) => {
      const page = row.page ?? 1;
      if (pageBreaks.at(-1)?.pageNumber !== page) pageBreaks.push({ pageNumber: page, startOffset: offset });
      const lh = row.font === "a" ? 1.32 : 1.61;
      const x = row.x ?? (row.font === "a" ? 10.4 : 8.7);
      lineSpans.push({
        pageNumber: page,
        startOffset: offset,
        endOffset: offset + row.text.length,
        y: row.top + lh * 0.8,
        yTop: row.top,
        yBottom: row.top + lh,
        xStart: x,
        xEnd: 90,
      });
      offset += row.text.length + 1;
    });
    return { text: rows.map((row) => row.text).join("\n"), pageBreaks, lineSpans };
  }

  function detailed(rows: readonly Row[], sections?: (text: string) => ParsedSection[]) {
    const { text, pageBreaks, lineSpans } = doc(rows);
    return parseQuestionsDetailed(text, sections ? sections(text) : parseSections(text), pageBreaks, lineSpans);
  }

  const XIAO_WANG_1 = "小王子对那里的玫瑰说：“你们长得并不像我的那朵玫瑰，你们什么都不是，你们很";
  const XIAO_WANG_2 = "普通。因为你们还没有被谁驯服，你们也没有去驯服谁！你们就像我当初见到的那只狐";

  it("between：解析之后另起一段（大空白 + 首行缩进 + 字号变大）的长段正文切成材料，不再进上一题解析", () => {
    const { questions, materials } = detailed([
      { text: "5.下面哪个场景更可能出现在生活中？( )", top: 18.45 },
      { text: "A.举头望明月B.手可摘星辰", top: 20.59 },
      { text: "正确答案:", top: 27.15, font: "a" },
      { text: "A", top: 29.55, font: "a" },
      { text: "答案解析：", top: 32.23, font: "a" },
      { text: "结合生活实际可知，选A。", top: 34.72, font: "a" },
      { text: XIAO_WANG_1, top: 40.29, x: 12.8 },
      { text: XIAO_WANG_2, top: 42.43 },
      { text: "6.以下哪个更准确的概括了文段( )", top: 46.7 },
      { text: "A.小王子介绍他和玫瑰之间的关系B.小王子介绍为什么他的玫瑰与众不同", top: 48.84 },
      { text: "7.从文段中无法体现小王子的什么特点( )", top: 55 },
      { text: "A.执着B.真诚", top: 57.14 },
      { text: "8.下列选项中第三笔笔顺相同的( )", top: 63 },
      { text: "A.罗列B.方向", top: 65.14 },
      { text: "9.下列哪个字是轴对称的( )", top: 71 },
      { text: "A.甲B.乙", top: 73.14 },
    ]);
    const q5 = questions.find((q) => q.number === "5");
    expect(q5?.analysis).toBe("结合生活实际可知，选A。");
    expect(materials).toHaveLength(1);
    const [material] = materials;
    expect(material).toMatchObject({
      origin: "between",
      sectionLabel: "default",
      pageNumber: 1,
      memberNumbers: ["6", "7"],
      content: XIAO_WANG_1 + XIAO_WANG_2,
      insertBefore: 1,
    });
    expect(material?.materialKey).toMatch(/^s\d+-m1$/);
    // 材料框：首行行顶 - 0.6 起，延伸到下一题（第 6 题行顶 46.7）之前 0.4。
    expect(material?.spans).toHaveLength(1);
    expect(material?.spans[0]?.part).toBe("question");
    expect(material?.spans[0]?.bbox.y).toBeCloseTo(40.29 - 0.6);
    expect((material?.spans[0]?.bbox.y ?? 0) + (material?.spans[0]?.bbox.height ?? 0)).toBeCloseTo(46.7 - 0.4);
    // 第 5 题的答案区框只到解析最后一行，不再盖住材料。
    const q5Answer = q5?.spans.find((span) => span.part === "answer");
    expect((q5Answer?.bbox.y ?? 0) + (q5Answer?.bbox.height ?? 0)).toBeCloseTo(34.72 + 1.32 + 0.6);
  });

  it("没有可靠的版式边界（字号、左边界与解析一致）时不切，保持旧行为", () => {
    const { questions, materials } = detailed([
      { text: "5.第五题( )", top: 18.45 },
      { text: "答案解析：", top: 32.23, font: "a" },
      { text: "结合生活实际可知，选A。", top: 34.72, font: "a" },
      { text: "这一段解析另起一段，但字号和左边界都和解析一样，所以仍然是解析的一部分，不能当材料切走。", top: 40, font: "a" },
      { text: "这一段解析另起一段，但字号和左边界都和解析一样，所以仍然是解析的一部分。", top: 41.8, font: "a" },
      { text: "6.第六题( )", top: 46.7 },
    ]);
    expect(materials).toEqual([]);
    expect(questions[0]?.analysis).toContain("所以仍然是解析的一部分");
  });

  it("从题块尾巴切下的材料推不出成员时，至少归紧跟着的那道题", () => {
    const { materials } = detailed([
      { text: "5.第五题( )", top: 18.45 },
      { text: "答案解析：", top: 32.23, font: "a" },
      { text: "结合生活实际可知，选A。", top: 34.72, font: "a" },
      { text: XIAO_WANG_1, top: 40.29, x: 12.8 },
      { text: XIAO_WANG_2, top: 42.43 },
      { text: "6.下列哪个字是轴对称的( )", top: 46.7 },
      { text: "7.下列哪个数最大( )", top: 55 },
    ]);
    expect(materials.map((m) => m.memberNumbers)).toEqual([["6"]]);
  });

  it("stemPrefix：边界可靠但短到不成材料的尾巴（划线句）挪到下一题题干开头", () => {
    const { questions, materials } = detailed([
      { text: "2.下列说法不正确的一项( )", top: 34.14 },
      { text: "A.甲B.乙", top: 36.28 },
      { text: "正确答案:", top: 47.11, font: "a" },
      { text: "D", top: 49.52, font: "a" },
      { text: "答案解析：", top: 52.19, font: "a" },
      { text: "乘兴而行，兴尽而返。", top: 54.69, font: "a" },
      { text: "夜大雪眠觉开室命酌酒四望皎然", top: 63.81 },
      { text: "3.划线句子断句正确的是( )", top: 68.09 },
      { text: "A.夜/大雪B.夜大雪", top: 70.23 },
    ]);
    expect(materials).toEqual([]);
    const [q2, q3] = questions;
    expect(q2?.analysis).toBe("乘兴而行，兴尽而返。");
    expect(q3?.stem).toBe("夜大雪眠觉开室命酌酒四望皎然划线句子断句正确的是( )");
    expect(q3?.spans[0]?.bbox.y).toBeCloseTo(63.81 - 0.6);
  });

  it("instruction：说明行起切（不论在不在答案区），成员按说明，正文不含说明行；没有行位置也照样切", () => {
    const text = [
      "21.第二十一题",
      "A.甲B.乙",
      "Read the following passage and choose the best answer to Question 22-23.",
      "In the town of Stellenbosch, people use ducks to protect their grapes.",
      "3.5 million people visit the town every year.",
      "22.Why do people use ducks?",
      "A.To eat B.To play",
      "23.Which is true?",
      "A.Yes B.No",
    ].join("\n");
    const { questions, materials, diagnostics } = parseQuestionsDetailed(text, parseSections(text));
    expect(questions[0]?.options).toEqual([
      { key: "A", content: "甲" },
      { key: "B", content: "乙" },
    ]);
    expect(materials).toHaveLength(1);
    expect(materials[0]).toMatchObject({
      origin: "instruction",
      memberNumbers: ["22", "23"],
      content: "In the town of Stellenbosch, people use ducks to protect their grapes.3.5 million people visit the town every year.",
      spans: [],
      span: null,
    });
    // 材料正文里的「3.5 million」不报 unrecognized_anchor。
    expect(diagnostics).toEqual([]);
  });

  it("leading：节标题之后、第一个题号之前的正文（去掉标题行）", () => {
    const { materials, questions } = detailed([
      { text: "【语文部分】", top: 3 },
      { text: "王子猷居山阴，夜大雪眠觉开室命酌酒四望皎然。因起彷徨，咏左思《招隐》诗。", top: 6, x: 12.2 },
      { text: "忽忆戴安道。时戴在剡，即便夜乘小舟就之。经宿方至，造门不前而返。", top: 8.14 },
      { text: "1.下面有关文言实词解释有误的是( )", top: 12.2 },
      { text: "A.经宿方至宿：住宿B.乘小舟就之就：前往", top: 14.34 },
      { text: "2.下列有关武汉传统小吃书写有误的一项是( )", top: 20 },
      { text: "A.麻元子B.糊米酒", top: 22.14 },
      { text: "3.下列哪个字是轴对称的( )", top: 28 },
      { text: "A.甲B.乙", top: 30.14 },
    ]);
    expect(materials.map((m) => [m.origin, m.sectionLabel, m.memberNumbers])).toEqual([
      ["leading", "语文部分", ["1"]],
    ]);
    expect(materials[0]?.content.startsWith("王子猷居山阴")).toBe(true);
    expect(questions).toHaveLength(3);
  });

  it("结构推断出的节从题号直接开始：上一节最后一题尾巴里的材料归下一节，是它的 leading 材料", () => {
    const rows: Row[] = [
      { text: "30.What is the similarity between the two ways? ( )", top: 72.37 },
      { text: "A. They both work.B. They both ruin your hairstyle.", top: 74.51 },
      { text: "正确答案:", top: 81.07, font: "a" },
      { text: "A", top: 83.56, font: "a" },
      { text: "答案解析：", top: 86.24, font: "a" },
      { text: "两种方法中，一个是直接将粘有口香糖的一部分头发剪掉，另一个是用油软化。", top: 88.73, font: "a" },
      { text: "王子猷居山阴，夜大雪眠觉开室命酌酒四望皎然。因起彷徨，咏左思《招隐》诗。", top: 3.66, x: 12.2, page: 2 },
      { text: "忽忆戴安道。时戴在剡，即便夜乘小舟就之。经宿方至，造门不前而返。人问其故", top: 5.8, page: 2 },
      { text: "1.下面有关文言实词解释有误的是( )", top: 12.21, page: 2 },
      { text: "A.经宿方至宿：住宿B.乘小舟就之就：前往", top: 14.35, page: 2 },
      { text: "2.下列说法不正确的一项( )", top: 34.14, page: 2 },
      { text: "A.文章表现出了王子猷洒脱率性的性格。B.无", top: 36.28, page: 2 },
    ];
    const { questions, materials } = detailed(rows, (text) => [
      { ordinal: 1, label: "英语部分", subject: "英语", isQuestionSection: true, startOffset: 0 },
      {
        ordinal: 2,
        label: "第2节",
        subject: null,
        isQuestionSection: true,
        startOffset: text.indexOf("1.下面有关"),
        source: "structural",
      },
    ]);
    expect(materials).toHaveLength(1);
    expect(materials[0]).toMatchObject({
      materialKey: "s2-m1",
      origin: "leading",
      sectionLabel: "第2节",
      pageNumber: 2,
      memberNumbers: ["1", "2"],
      insertBefore: 1,
    });
    expect(questions[0]?.analysis).toBe("两种方法中，一个是直接将粘有口香糖的一部分头发剪掉，另一个是用油软化。");
  });
});

describe("答案回抽：解析开头的选项字母（2024答案 英语部分实测，优先级最低）", () => {
  it("「答案解析：B。…」「答案解析：C。…」：没有答案行时取开头字母，标 inferred", () => {
    const [olympics] = parse(
      ["【正式题目】", "1. The 2024 Summer Olympic Games will be held in ___ next month.", "答案解析：B。2024 年夏季奥运会将于下个月在法国巴黎举办（对应图中埃菲尔铁塔）。"].join("\n"),
    );
    expect([olympics?.answer, olympics?.answerSource]).toEqual(["B", "inferred"]);

    const [roads] = parse(
      [
        "【正式题目】",
        "2. Which of the following road signs is the wrong one?",
        "A.Xudong St.(徐东大街)",
        "B.Zhongshan Ave.(中山大道)",
        "C.Zhong South Rd.(中南路)",
        "D.Qiangwei Rd.(蔷薇路)",
        "答案解析：C。以下哪个路名翻译是错误的？C 项中南路应该是 Zhongnan Rd .其余选项的路",
      ].join("\n"),
    );
    expect([roads?.answer, roads?.answerSource, roads?.type]).toEqual(["C", "inferred", "single"]);
  });

  it("「答案解析：AD。…应该选 A 土豆和 D 胡萝卜」：句式只抽到 A，是开头 AD 的真子集，取 AD", () => {
    const [q] = parse(
      ["【模拟题目】", "2. Which of them grow in the soil?", "答案解析：AD。下面哪些是从土里长出来的？应该选 A 土豆和 D 胡萝卜。"].join("\n"),
    );
    expect([q?.answer, q?.answerSource]).toEqual(["AD", "inferred"]);
  });

  it("句式回抽到的字母不是开头字母的子集时，句式优先（开头的「A.」只是逐项点评）", () => {
    const [q] = parse(["1.题干", "A.甲", "B.乙", "答案解析：A.说法错误，B.说法正确，故此题选B。"].join("\n"));
    expect(q?.answer).toBe("B");
  });

  it("题目有选项时，开头字母必须都是本题的选项字母；「A,B.C 分别可写为…」不算（逗号不在分隔符里）", () => {
    const [notAKey] = parse(["1.题干", "A.甲", "B.乙", "答案解析：C。解释"].join("\n"));
    expect([notAKey?.answer, notAKey?.answerSource]).toEqual(["", null]);
    const [listing] = parse(["3.下列算式中，计算结果最大的是()。", "答案解析：A,B.C 分别可写为 2021×2027,2022×2026,2024×2024。"].join("\n"));
    expect(listing?.answer).toBe("");
  });

  it("有答案行时不看解析开头", () => {
    const [q] = parse(["1.题干", "A.甲", "B.乙", "正确答案:A", "答案解析：B。其实是 B"].join("\n"));
    expect([q?.answer, q?.answerSource]).toEqual(["A", "original"]);
  });
});

describe("答案 / 解析标签的另外两种写法（2024答案 实测原文）", () => {
  it("行首「答案：C 选项」是答案标签（正式题目第 29 题），不再留在题干里", () => {
    const [q] = parse(
      [
        "【正式题目】",
        "29.一个是有一幅画着水果蔬菜五谷杂粮的图（或照片），选项有“睡觉前多吃饭“要吃各种",
        "不同的食物”等；",
        "【常识&字音】下列关于五谷常识及读音不正确的一项是？",
        "答案：C 选项",
      ].join("\n"),
    );
    expect([q?.answer, q?.answerSource]).toEqual(["C 选项", "original"]);
    expect(q?.stem).not.toContain("答案");
  });

  it("「答案：C 项解析：本题考查病句修改…」同一行里的「解析：」切出解析；行首单独的「解析：」也是解析标签", () => {
    const [q1] = parse(
      [
        "1.该段文字中有语病的一项是？",
        "A.第①句",
        "B.第②句",
        "答案：C 项解析：本题考查病句修改。第③句既有“随着”又有“使”，导致句子没有主语，",
        "去掉任意一个即可。故选 C。",
      ].join("\n"),
    );
    expect(q1?.answer).toBe("C 项");
    expect(q1?.analysis).toBe("本题考查病句修改。第③句既有“随着”又有“使”，导致句子没有主语，去掉任意一个即可。故选 C。");

    const [q2] = parse(
      ["1.下列哪项两个成语结构不一致？", "A. 目中无人心里有鬼", "答案：C 项", "解析：ABD 词性和结构匹配一致，C 项词性结构不一样"].join("\n"),
    );
    expect([q2?.answer, q2?.analysis]).toEqual(["C 项", "ABD 词性和结构匹配一致，C 项词性结构不一样"]);
  });

  it("同一行带【答案】与【解析】（数学部分第 2 题，两种顺序都行）：各归各的", () => {
    const [q] = parse(
      [
        "2.请问它们吃完这堆竹子最终用了多少天？()",
        "A.16",
        "B.17",
        "C.18",
        "D.19",
        "【答案】C【解析】根据效率比设份数，可得总份数(3+2+1)×5×3=90 份，假设不休，则工",
        "作总量为 90+4×3+2×3=108 份，108÷(3+2+1)=18 天。",
      ].join("\n"),
    );
    expect([q?.answer, q?.answerSource]).toEqual(["C", "original"]);
    expect(q?.analysis).toBe("根据效率比设份数，可得总份数(3+2+1)×5×3=90 份，假设不休，则工作总量为 90+4×3+2×3=108 份，108÷(3+2+1)=18 天。");

    const [reversed] = parse(["1.题干", "A.甲", "B.乙", "【解析】甲不对，乙对。【答案】B"].join("\n"));
    expect([reversed?.answer, reversed?.analysis]).toEqual(["B", "甲不对，乙对。"]);
  });

  it("不误伤：「答案解析：」不是「答案：」；解析句子中间的「…的答案：」、解析里折行到行首的「答案：」都还是解析", () => {
    const [labelled] = parse(["1.题干", "A.甲", "正确答案:A", "答案解析：本题的答案：A，因为甲对。"].join("\n"));
    expect([labelled?.answer, labelled?.analysis]).toEqual(["A", "本题的答案：A，因为甲对。"]);

    const [wrapped] = parse(["1.题干", "A.甲", "正确答案:A", "答案解析：综合以上两点可以得出本题的", "答案：甲的说法成立。"].join("\n"));
    expect([wrapped?.answer, wrapped?.analysis]).toEqual(["A", "综合以上两点可以得出本题的答案：甲的说法成立。"]);
  });

  it("标签之前的文字留在原来的阶段里（「D.丁物质正确答案:A」：D 选项是「丁物质」，答案是 A）", () => {
    const [q] = parse(["1.题干", "A.甲物质B.乙物质C.丙物质D.丁物质正确答案:A"].join("\n"));
    expect(q?.options.at(-1)).toEqual({ key: "D", content: "丁物质" });
    expect(q?.answer).toBe("A");
  });

  it("新标签同样决定题面 / 答案区的切分点，也参与吞题诊断", () => {
    const text = ["1.下列关于五谷常识的一项是？", "A.甲", "答案：C 选项", "解析：略", "【病句修改】该段文字中有语病的一项是？", "答案：C 项"].join("\n");
    const lineSpans: LineSpan[] = [];
    let offset = 0;
    text.split("\n").forEach((line, i) => {
      lineSpans.push({ pageNumber: 1, startOffset: offset, endOffset: offset + line.length, y: 12 + 5 * i, yTop: 10 + 5 * i, yBottom: 13 + 5 * i, xStart: 20, xEnd: 60 });
      offset += line.length + 1;
    });
    const { questions, diagnostics } = parseQuestionsDetailed(text, parseSections(text), undefined, lineSpans);
    const answerSpan = questions[0]?.spans.find((span) => span.part === "answer");
    expect(answerSpan?.bbox.y).toBeCloseTo(10 + 5 * 2 - 0.6);
    expect(diagnostics.map((d) => [d.kind, d.number, d.text])).toEqual([["swallowed_question", "1", "答案：C 项"]]);
  });
});
