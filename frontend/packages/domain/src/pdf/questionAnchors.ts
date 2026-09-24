/**
 * 题号锚点扫描——08b 第二阶段计划：从阅读顺序文本里找出所有形如"N."/"N、"的题号锚点
 * 及其行首偏移量，供两处共用同一套"什么算题号锚点"的定义：
 *
 * 1. `parseQuestions.ts::splitIntoBlocks`——按节切分后，在一节内部逐行找锚点切题。
 * 2. `parseSections.ts`——题号回退推断学科边界（真实数据实测：`2020`-`2023`答案卷
 *    的学科分界完全不出现在文字层里，唯一可用信号是题号从一个较大值回退到 1/2 附近，
 *    见该文件的模块 docstring）。
 *
 * 两处如果各自维护一份正则，一旦其中一处后续改了排除规则（比如新增一种要排除的小数
 * 格式），另一处会静默看到不一样的锚点集合——这个模块存在的唯一理由就是防止这种分叉。
 */

/** 题号锚点：行首 1~2 位数字 + 「.」或「、」，且紧跟字母/汉字/括号——排除「1.5 千克」
 * 这类小数、「1:2」这类比例被误认成题号（08b 文档 §3.3）。
 *
 * 例外：紧跟着 4 位数字 + 「年」，如「19.2020年4月30日，嫦娥四号着陆器……」
 * （08b 第二阶段真实基准测试实测：`2020答案.pdf` 第 13 页真题）——题号后面第一个
 * 字符是数字时，原规则一律当成小数点排除，但年份恰好也是"数字后面紧跟数字"，会把
 * 一道真实存在、题干以年份开头的题目整个漏掉（连同它的所有内容一起被吞进上一题）。
 * 小数在这份数据集里从未观察到超过 2 位小数（"1.5"“19.25”），而年份恒定 4 位，
 * 两者用长度就能可靠区分，不需要更复杂的判断。 */
const QUESTION_ANCHOR_RE = /^(\d{1,2})[.、](?=[A-Za-z一-鿿（(]|\d{4}年)/;

export interface QuestionAnchorMatch {
  /** 题号锚点的数字部分——转成 number 供题号回退判定做大小比较。 */
  number: number;
  /** 题号锚点数字部分的原始字符串（未做任何数值转换）。 */
  rawNumber: string;
  /** 锚点所在行的行首，在传入文本里的绝对字符偏移量。 */
  offset: number;
}

/**
 * 扫描整段文字（不要求预先按节切分），按出现顺序返回每一个题号锚点及其行首偏移量。
 * 只在每一行的行首位置检查——与 `splitIntoBlocks` 对已经切好范围的节文字做的检查是
 * 同一条正则、同一套排除规则，见模块顶部说明。
 */
export function scanQuestionAnchors(text: string): QuestionAnchorMatch[] {
  const matches: QuestionAnchorMatch[] = [];
  let offset = 0;
  for (const line of text.split("\n")) {
    const anchor = QUESTION_ANCHOR_RE.exec(line);
    if (anchor?.[1]) {
      matches.push({ number: Number.parseInt(anchor[1], 10), rawNumber: anchor[1], offset });
    }
    offset += line.length + 1; // +1 补回被 split 吃掉的 "\n"
  }
  return matches;
}

export { QUESTION_ANCHOR_RE };
