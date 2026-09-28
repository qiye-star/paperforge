/**
 * 题目来源标注（docs/rebuild/10f §五，决策 43）——审核台的「入库后合并」「另见」、题库卡片的来源行、组卷的已选题列表
 * 共用这一处，保证三个地方写的是同一句话：
 *
 *   title  = 「2021答案 · 数学部分 · 第 11 题」（文档名去掉 `.pdf`；节名为空时略过那一段）
 *   detail = 「9月27日 10:49 上传」（本机时区；原卷已被「只移除原卷」删掉时加「 · 原卷已移除」）
 *
 * **始终带上传时间**：库里已有同名的几份（副本、重传），只有上传时间分得开。
 *
 * 纯函数、零 IO、零 React。入参只要来源的这几个字段（结构类型）——本包不能 import `@jianti/api-client`
 * 的生成类型，调用方直接把 `QuestionSourceOut` 传进来即可。
 */

/** `formatQuestionSource` 用到的来源字段（`QuestionSourceOut` 的子集）。 */
export interface QuestionSourceFields {
  documentName: string;
  sectionLabel: string;
  number: string;
  /** 文档上传时间（服务端 ISO 8601）；不带时区后缀的按 UTC 解释。 */
  uploadedAt: string;
  /** 原卷 PDF 已被「只移除原卷」删掉。 */
  sourceRemoved: boolean;
}

export interface FormattedQuestionSource {
  /** 「2021答案 · 数学部分 · 第 11 题」 */
  title: string;
  /** 「9月27日 10:49 上传」，原卷已移除时「9月27日 10:49 上传 · 原卷已移除」 */
  detail: string;
}

const PDF_SUFFIX = /\.pdf$/i;

/** 文档名去掉末尾的 `.pdf`（大小写不限）；去完是空串就退回原名。 */
export function questionSourceDocumentTitle(documentName: string): string {
  const name = documentName.trim();
  return name.replace(PDF_SUFFIX, "").trim() || name;
}

/** 文档名之后的那段位置：「数学部分 · 第 11 题」；节名 / 题号为空的那一段略过。 */
export function questionSourceLocation(source: Pick<QuestionSourceFields, "sectionLabel" | "number">): string {
  const section = source.sectionLabel.trim();
  const number = source.number.trim();
  return [section, number ? `第 ${number} 题` : ""].filter(Boolean).join(" · ");
}

/** 末尾的时区后缀：`Z` / `+08:00` / `+0800` / `+08`。 */
const ZONE_SUFFIX = /(?:z|[+-]\d{2}(?::?\d{2})?)$/i;

/**
 * 解析服务端时间：没有时区后缀的按 UTC（服务端存 UTC）；日期与时间之间的空格当 `T`；小数秒截到毫秒
 * （Python 给微秒，超过 3 位不在 ECMAScript 的日期格式里）。解析不了返回 `null`。
 */
function parseUploadedAt(value: string): Date | null {
  let text = value.trim().replace(/^(\d{4}-\d{2}-\d{2}) (?=\d)/, "$1T");
  if (!text) return null;
  text = text.replace(/(\.\d{3})\d+/, "$1");
  const timeIndex = text.indexOf("T");
  if (timeIndex >= 0 && !ZONE_SUFFIX.test(text.slice(timeIndex + 1))) text = `${text}Z`;
  const date = new Date(text);
  return Number.isNaN(date.getTime()) ? null : date;
}

function pad2(value: number): string {
  return String(value).padStart(2, "0");
}

/** 「M月D日 HH:mm 上传」，本机时区；时间解析不了时写「上传时间未知」（仍然占住这一段，不悄悄省掉）。 */
function uploadedLabel(uploadedAt: string): string {
  const date = parseUploadedAt(uploadedAt);
  if (!date) return "上传时间未知";
  return `${date.getMonth() + 1}月${date.getDate()}日 ${pad2(date.getHours())}:${pad2(date.getMinutes())} 上传`;
}

/** 一个来源的两行文字（见文件头）。 */
export function formatQuestionSource(source: QuestionSourceFields): FormattedQuestionSource {
  const title = [questionSourceDocumentTitle(source.documentName), questionSourceLocation(source)]
    .filter(Boolean)
    .join(" · ");
  const uploaded = uploadedLabel(source.uploadedAt);
  return { title, detail: source.sourceRemoved ? `${uploaded} · 原卷已移除` : uploaded };
}

/** 生成文档的名字前缀（后端生成变式时写的「AI 变式 · 」，可能叠了几层）。界面不写「AI」（决策 45）。 */
const GENERATED_PREFIX = /^(?:\s*AI\s*变式\s*·\s*)+/i;

/**
 * 09c §7.7：变式题的来源一句。`document.origin === "generated"` 时用它替代「AI 变式 · … · 原卷已移除」那一长串：
 * 去掉「AI 变式 · 」前缀与 `.pdf`，写成「变式 · 源自《2021答案》」；去完什么都不剩时写「变式题」。
 */
export function formatVariationSource(documentName: string): string {
  const base = questionSourceDocumentTitle(documentName.replace(GENERATED_PREFIX, ""));
  const title = base.replace(GENERATED_PREFIX, "").trim();
  return title ? `变式 · 源自《${title}》` : "变式题";
}

/**
 * 09c §7.10：文档名是不是后端生成变式时起的名字（带「AI 变式 · 」前缀）。题目详情（`QuestionOut`）没有文档的 `origin`，
 * 题库刷新打开编辑面板、这道题又不在当前页时，只能按名字判断它是不是变式题。
 */
export function isGeneratedDocumentName(documentName: string): boolean {
  return /^\s*AI\s*变式\s*·/i.test(documentName);
}
