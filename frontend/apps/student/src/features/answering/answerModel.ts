/**
 * 作答页的纯规则（docs/rebuild/13 Task 17）：本地草稿形状、与服务端草稿的互转、填空多空的拆合、
 * 是否已答、答题卡分组、下一张照片的序号、体积与时间的说法。不碰 React。
 */
import type { AnswerResult, MySubmission } from "@jianti/api-client";
import { typeLabels, type DraftAnswer, type QuestionType } from "@jianti/domain";

export type SubmissionItem = MySubmission["items"][number];
export type AnswerImage = AnswerResult["images"][number];
export type AnswerMode = MySubmission["answerMode"];

/** 本地草稿：选择题存选项，填空 / 解答存文字（多空填空用 `BLANK_SEPARATOR` 拼成一串）。 */
export interface LocalDraft {
  choiceKeys: string[];
  text: string;
}

export function isChoiceType(type: QuestionType): boolean {
  return type === "single" || type === "multiple";
}

/** 按作答方式决定这道题收不收点选 / 文字、收不收照片（R22：online 不收照片，photo 不收点选 / 文字）。 */
export function structuredAllowed(mode: AnswerMode): boolean {
  return mode !== "photo";
}

export function photosAllowed(mode: AnswerMode, type: QuestionType): boolean {
  if (mode === "online") return false;
  if (mode === "photo") return true;
  // both：选择题点选即可，拍照区只给要写过程 / 写答案的题。
  return !isChoiceType(type);
}

export function seedDraft(item: SubmissionItem): LocalDraft {
  return { choiceKeys: [...(item.answer.choiceKeys ?? [])].sort(), text: item.answer.text ?? "" };
}

/** 本地草稿 → 服务端草稿（`diffDrafts` 的比较单位）：选择题只带 `choiceKeys`，其余只带 `text`。 */
export function toDraftAnswer(item: SubmissionItem, draft: LocalDraft): DraftAnswer {
  return isChoiceType(item.question.type)
    ? { questionId: item.questionId, choiceKeys: draft.choiceKeys }
    : { questionId: item.questionId, text: draft.text };
}

// ---- 填空：每空一个输入框 ----

/**
 * 多空之间的分隔符：全角分号。后端 `normalize_answer` 把它归一成 `;`，与老师「3；5」式的标准答案能对上；
 * 对不上也只是转人工（R11，不判错）。
 */
export const BLANK_SEPARATOR = "；";

const BLANK_PATTERN = /_{2,}|＿{2,}|（[\s\u3000]*）|\([\s\u3000]*\)/g;
const MAX_BLANKS = 8;

/** 从题干数空：连续下划线、空括号各算一空；数不出来按 1 空。 */
export function countBlanks(stem: string): number {
  const found = stem.match(BLANK_PATTERN)?.length ?? 0;
  return Math.min(MAX_BLANKS, Math.max(1, found));
}

/**
 * 多空时单空里的全角「；」一律换成半角「;」（I2 串位修复，二选一里选了「输入时替换」而不是「本地按数组存」）：
 * 全角「；」是多空的分隔符，学生在某一空里打「x=1；y=2」如果原样拼接，回填时就会被拆到下一空（串位）。
 * 换成半角后语义不变——后端 `normalize_answer` 本来就把「；」归一成「;」再比对，自动判分结果与原样一致；
 * 本地草稿形状也不用改（仍是一串 text，autosave / diff / 回填的口径全都不动）。不给提示：输入框里直接显示「;」。
 * 只有一空时不替换（没有分隔的必要，学生写什么存什么）。
 */
export function sanitizeBlank(value: string): string {
  return value.replaceAll(BLANK_SEPARATOR, ";");
}

/**
 * 服务端字符串 → 每空的值。服务端文本里分隔符多于空数（旧数据、或别的端存的）时按空数截断，多余部分并入最后一空。
 */
export function splitBlanks(text: string, count: number): string[] {
  if (count <= 1) return [text];
  const parts = text === "" ? [] : text.split(BLANK_SEPARATOR);
  const head = parts.slice(0, count - 1);
  const tail = parts.slice(count - 1).join(BLANK_SEPARATOR);
  const values = [...head, tail];
  while (values.length < count) values.push("");
  return values.slice(0, count);
}

/** 全部空都没填 → 空串（不建作答行）；否则按位置拼，空着的空保留位置。多空时每空先过 `sanitizeBlank`。 */
export function joinBlanks(values: readonly string[]): string {
  if (values.every((value) => value.trim() === "")) return "";
  if (values.length <= 1) return values.join(BLANK_SEPARATOR);
  return values.map(sanitizeBlank).join(BLANK_SEPARATOR);
}

const CIRCLED = ["①", "②", "③", "④", "⑤", "⑥", "⑦", "⑧"];

export function blankLabel(index: number): string {
  return CIRCLED[index] ?? `第 ${index + 1} 空`;
}

// ---- 是否已答、答题卡 ----

export function isAnswered(draft: LocalDraft | undefined, images: readonly AnswerImage[]): boolean {
  if (images.length > 0) return true;
  if (!draft) return false;
  return draft.choiceKeys.length > 0 || draft.text.split(BLANK_SEPARATOR).some((part) => part.trim() !== "");
}

export interface SheetSection {
  type: QuestionType;
  label: string;
  /** 这一组里各题在整份作业里的下标（0 起）。 */
  indexes: number[];
}

/** 答题卡按题型分组：组的顺序照题目在作业里第一次出现的顺序。 */
export function groupByType(items: readonly SubmissionItem[]): SheetSection[] {
  const sections: SheetSection[] = [];
  items.forEach((item, index) => {
    const type = item.question.type;
    let section = sections.find((candidate) => candidate.type === type);
    if (!section) {
      section = { type, label: typeLabels[type], indexes: [] };
      sections.push(section);
    }
    section.indexes.push(index);
  });
  return sections;
}

// ---- 照片 ----

const IMAGE_INDEX = /\/(\d+)\.[a-z]+$/i;

/**
 * 下一张照片的序号：服务端 key 是 `submissions/{sid}/{qid}/{index}.jpg`（`submission_image_key`），
 * 删掉中间一张之后不能直接用 `images.length`，否则会撞上还在的那张的 key。取最小的没用过的序号。
 */
export function nextImageIndex(keys: readonly string[], reserved: readonly number[] = []): number {
  const used = new Set<number>(reserved);
  for (const key of keys) {
    const match = IMAGE_INDEX.exec(key);
    if (match) used.add(Number(match[1]));
  }
  let index = 0;
  while (used.has(index)) index += 1;
  return index;
}

export const ACCEPTED_IMAGE_TYPES = ["image/jpeg", "image/png", "image/webp"] as const;

export function formatBytes(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  if (bytes >= 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${bytes} B`;
}

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

export function formatHms(date: Date): string {
  return `${pad2(date.getHours())}:${pad2(date.getMinutes())}:${pad2(date.getSeconds())}`;
}

/** 顶栏倒计时：一天以内「5:12:08」，更久「2 天 3 小时」；已过返回 null。 */
export function formatCountdown(ms: number): string | null {
  if (ms <= 0) return null;
  const total = Math.floor(ms / 1000);
  const hours = Math.floor(total / 3600);
  if (hours >= 24) return `${Math.floor(hours / 24)} 天 ${hours % 24} 小时`;
  return `${hours}:${pad2(Math.floor((total % 3600) / 60))}:${pad2(total % 60)}`;
}

/** 服务端各题 `answeredAt` 的最大值：刷新进来时「已自动保存」显示它。 */
export function latestAnsweredAt(items: readonly SubmissionItem[]): Date | null {
  let latest: number | null = null;
  for (const item of items) {
    if (!item.answer.answeredAt) continue;
    const at = Date.parse(item.answer.answeredAt);
    if (!Number.isNaN(at) && (latest === null || at > latest)) latest = at;
  }
  return latest === null ? null : new Date(latest);
}
