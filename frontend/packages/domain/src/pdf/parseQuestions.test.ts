import { describe, expect, it } from "vitest";
import { parseQuestions, type LineSpan, type PageBreak } from "./parseQuestions";
import { parseSections } from "./parseSections";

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
