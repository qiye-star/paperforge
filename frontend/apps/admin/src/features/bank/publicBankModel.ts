/**
 * 公共题库页的纯逻辑：采纳结果汇总与失败原因、修正表单的差异请求体、错误文案（docs/rebuild/14 §4.1）。
 * 错误只按 `ApiError.code` 分支，不匹配 `detail` 文案（frontend/CLAUDE.md 硬规则）。
 */
import {
  ApiError,
  type AdoptItemResult,
  type AdoptResponse,
  type PublicQuestionDetail,
  type PublicQuestionPatch,
} from "@jianti/api-client";

/** 采纳一次最多 50 道（后端 `questionIds` 1..50）。 */
export const ADOPT_LIMIT = 50;
export const POOL_PAGE_SIZE = 20;

/** 单题失败原因码 → 中文。`errorCode` 来自服务端逐题结果，缺失或未知时给兜底文案。 */
const ADOPT_FAILURES: Readonly<Record<string, string>> = {
  not_found: "题目已不在校本共享池里（可能被教师或校管下架），请刷新列表",
  question_not_in_bank: "这道题还没有审核入库，或所在试卷没有处理完，暂时不能采纳",
  adopt_asset_missing: "题目的配图文件缺失，无法复制到公共题库",
  conflict: "同一时间有别的采纳在处理这道题，请稍后重试",
  forbidden: "当前账号没有采纳的权限",
};

export function describeAdoptFailure(code: string | null | undefined): string {
  if (!code) return "采纳失败，请稍后重试";
  return ADOPT_FAILURES[code] ?? `采纳失败（${code}）`;
}

export interface AdoptSummary {
  adopted: number;
  alreadyAdopted: number;
  failed: number;
  failures: AdoptItemResult[];
}

export function summarizeAdopt(result: AdoptResponse): AdoptSummary {
  return {
    adopted: result.adopted,
    alreadyAdopted: result.alreadyAdopted,
    failed: result.failed,
    failures: result.results.filter((item) => item.status === "failed"),
  };
}

/** 汇总一行话：「成功 2 道，已采纳过 1 道，失败 0 道」。 */
export function adoptSummaryText(summary: AdoptSummary): string {
  return `成功采纳 ${summary.adopted} 道，之前已采纳 ${summary.alreadyAdopted} 道，失败 ${summary.failed} 道`;
}

/** 采纳请求整体失败（网络 / 参数 / 权限），区别于逐题失败。 */
export function describeAdoptRequestError(error: unknown): string {
  if (!(error instanceof ApiError)) return "网络异常，采纳请求没有完成，请稍后重试";
  if (error.code === "validation_failed") return `一次最多采纳 ${ADOPT_LIMIT} 道题，请减少选择后再试`;
  return `采纳失败（${error.code}）`;
}

const UPDATE_ERRORS: Readonly<Record<string, string>> = {
  not_found: "这道公共题已不存在，请刷新列表",
  forbidden: "当前账号没有修改公共题的权限",
};

export function describeUpdateError(error: unknown): string {
  if (!(error instanceof ApiError)) return "网络异常，请稍后重试";
  if (error.code === "validation_failed") return "填写的内容没有通过校验：题干不能为空，选择题至少要有两个选项";
  return UPDATE_ERRORS[error.code] ?? `保存失败（${error.code}）`;
}

const STATUS_ERRORS: Readonly<Record<string, string>> = {
  not_found: "这道公共题已不存在，请刷新列表",
  forbidden: "当前账号没有下架 / 上架的权限",
};

export function describeStatusError(error: unknown): string {
  if (!(error instanceof ApiError)) return "网络异常，请稍后重试";
  return STATUS_ERRORS[error.code] ?? `操作失败（${error.code}）`;
}

// ---- 修正表单 ----

export interface OptionDraft {
  key: string;
  content: string;
}

export interface PublicQuestionForm {
  type: PublicQuestionDetail["type"];
  stem: string;
  options: OptionDraft[];
  answer: string;
  analysis: string;
  score: string;
  /** 标签用逗号 / 顿号 / 空白分隔的文本。 */
  tags: string;
}

export function parseTagInput(text: string): string[] {
  const seen = new Set<string>();
  for (const part of text.split(/[,，、;；\s]+/)) {
    const name = part.trim();
    if (name) seen.add(name);
  }
  return [...seen];
}

export function formFromDetail(detail: PublicQuestionDetail): PublicQuestionForm {
  return {
    type: detail.type,
    stem: detail.stem,
    options: (detail.options ?? []).map((option) => ({ key: option.key, content: option.content })),
    answer: detail.answer,
    analysis: detail.analysis,
    score: String(detail.score),
    tags: (detail.tags ?? []).map((tag) => tag.name).join("、"),
  };
}

export function isChoiceType(type: string): boolean {
  return type === "single" || type === "multiple";
}

/** 与详情比较，只带改动过的字段（PATCH 是按字段合并；未改的不要发，避免覆盖别人刚做的修正）。 */
export function buildPatch(detail: PublicQuestionDetail, form: PublicQuestionForm): PublicQuestionPatch {
  const patch: PublicQuestionPatch = {};
  if (form.type !== detail.type) patch.type = form.type;
  if (form.stem !== detail.stem) patch.stem = form.stem;
  if (form.answer !== detail.answer) patch.answer = form.answer;
  if (form.analysis !== detail.analysis) patch.analysis = form.analysis;
  const score = Number(form.score);
  if (form.score.trim() !== "" && Number.isFinite(score) && score !== detail.score) patch.score = score;
  if (isChoiceType(form.type)) {
    const before = JSON.stringify((detail.options ?? []).map((o) => [o.key, o.content]));
    const after = JSON.stringify(form.options.map((o) => [o.key, o.content]));
    if (before !== after) patch.options = form.options.map((option) => ({ key: option.key, content: option.content }));
  }
  const nextTags = parseTagInput(form.tags);
  const prevTags = (detail.tags ?? []).map((tag) => tag.name);
  if (JSON.stringify([...nextTags].sort()) !== JSON.stringify([...prevTags].sort())) patch.tags = nextTags;
  return patch;
}

export function isEmptyPatch(patch: PublicQuestionPatch): boolean {
  return Object.keys(patch).length === 0;
}

/** 表单本地校验：返回错误文案，通过返回 null。 */
export function validateForm(form: PublicQuestionForm): string | null {
  if (!form.stem.trim()) return "题干不能为空";
  if (form.score.trim() !== "" && !(Number.isFinite(Number(form.score)) && Number(form.score) >= 0)) return "分值需要是不小于 0 的数字";
  if (isChoiceType(form.type)) {
    if (form.options.length < 2) return "选择题至少要有两个选项";
    if (form.options.some((option) => !option.key.trim() || !option.content.trim())) return "选项的编号和内容都不能为空";
    if (new Set(form.options.map((option) => option.key.trim())).size !== form.options.length) return "选项编号不能重复";
  }
  return null;
}

export function nextOptionKey(options: readonly OptionDraft[]): string {
  const used = new Set(options.map((option) => option.key));
  for (let code = 65; code <= 90; code += 1) {
    const key = String.fromCharCode(code);
    if (!used.has(key)) return key;
  }
  return String(options.length + 1);
}
