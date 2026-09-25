/**
 * 题号的客户端归一化——**服务端规则的逐行镜像**，只用来驱动「未匹配题号 → 人工绑定」建议 UI。
 *
 * 权威归一化与匹配发生在服务端：`backend/packages/jianti-domains/src/jianti_domains/
 * ingestion/answer_matching.py::normalize_answer_number`（T5A 落地）。前端这里复制一份，只是
 * 为了让教师在绑定下拉框里输入 `"01"` 时能知道它对应哪道 `"1"` 题、以及在选项里给出建议的
 * 候选；**任何真正的匹配判定都以服务端为准**，两边的结果若有一天分叉，服务端赢。
 *
 * 规则（与服务端一一对应，顺序也照抄）：
 *
 *   1. 去首尾空白（JS `String.trim()` 与 Python `str.strip()` 都涵盖全角空格 U+3000）
 *   2. 全角数字 U+FF10–U+FF19 → 半角 ASCII 0–9（只转数字，不碰别的全角字符）
 *   3. 归一化后为空 / 纯空白 → `""`
 *   4. 整串都是半角数字 → 去前导零；去完为空则退回 `"0"`（`"0"`/`"00"` 不能和「没有题号」的
 *      空串混淆）
 *   5. 其余形状原样返回——非法题号（如 `"5-1"`）不试图「修好」它，非法性属于服务端
 *      `integrity.is_valid_question_number` 的职责
 *
 * 刻意用显式码位映射而不是 `String.prototype.normalize("NFKC")`：NFKC 会把 `"①"` 折成 `"1"`、
 * `"½"` 折成 `"1⁄2"`，远超「全角数字转半角」的授权范围——服务端同样用显式映射，两边必须一致。
 */

/** 全角数字块 U+FF10–U+FF19；`− 0xFEE0` 即得对应半角码位。 */
const FULLWIDTH_DIGIT = /[０-９]/g;

/** 全是半角数字（空串不算，空串在上一分支已经返回）。 */
const ASCII_DIGITS_ONLY = /^[0-9]+$/;

export function normalizeQuestionNumber(raw: string): string {
  // `String(raw)` 对齐服务端的 `str(raw)`：调用方若从 JSON / 表单递进一个数字也不会炸。
  const text = String(raw)
    .trim()
    .replace(FULLWIDTH_DIGIT, (char) => String.fromCharCode(char.charCodeAt(0) - 0xfee0));

  if (!text) return "";
  if (ASCII_DIGITS_ONLY.test(text)) return text.replace(/^0+/, "") || "0";
  return text;
}
