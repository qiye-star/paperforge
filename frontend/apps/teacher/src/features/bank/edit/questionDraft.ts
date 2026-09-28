/**
 * 09c §7.9：编辑面板的表单草稿与补丁。补丁只含改过的字段，**永不含 status**（就地编辑不改审核状态）、sectionId、tagIds；
 * 标签走单独的 PUT /questions/{id}/tags（按名整集替换），不在这里。
 */
import type { components, QuestionDetail } from "@jianti/api-client";
import type { QuestionType } from "@jianti/domain";

type QuestionPatchRequest = components["schemas"]["QuestionPatchRequest"];

export const OPTION_KEYS = ["A", "B", "C", "D", "E", "F", "G", "H"] as const;
const CHOICE_TYPES: readonly string[] = ["single", "multiple"];

export interface QuestionDraft {
  type: QuestionType;
  score: string;
  number: string;
  stem: string;
  options: { key: string; content: string }[];
  answer: string;
  analysis: string;
  tags: string[];
}

export function isChoiceType(type: string): boolean {
  return CHOICE_TYPES.includes(type);
}

export function draftFromQuestion(question: QuestionDetail): QuestionDraft {
  return {
    type: question.type as QuestionType,
    score: String(question.score ?? ""),
    number: question.number ?? "",
    stem: question.stem ?? "",
    options: (question.options ?? []).map((option) => ({ key: option.key, content: option.content })),
    answer: question.answer ?? "",
    analysis: question.analysis ?? "",
    tags: (question.tags ?? []).map((tag) => tag.name),
  };
}

function sameOptions(a: QuestionDraft["options"], b: QuestionDraft["options"]): boolean {
  return a.length === b.length && a.every((option, index) => option.key === b[index]!.key && option.content === b[index]!.content);
}

export function tagsChanged(a: readonly string[], b: readonly string[]): boolean {
  const left = new Set(a);
  const right = new Set(b);
  return left.size !== right.size || [...left].some((name) => !right.has(name));
}

/** 分值输入框里是合法数字（空白不算：空白时不发 score）。 */
export function scoreIsValid(score: string): boolean {
  return score.trim() === "" || Number.isFinite(Number(score));
}

export function draftPatch(original: QuestionDraft, draft: QuestionDraft): QuestionPatchRequest {
  const patch: QuestionPatchRequest = {};
  if (draft.type !== original.type) patch.type = draft.type;
  if (draft.stem !== original.stem) patch.stem = draft.stem;
  if (draft.number !== original.number) patch.number = draft.number;
  if (draft.answer !== original.answer) patch.answer = draft.answer;
  if (draft.analysis !== original.analysis) patch.analysis = draft.analysis;
  if (draft.score !== original.score) {
    const score = Number(draft.score);
    if (draft.score.trim() !== "" && Number.isFinite(score)) patch.score = score;
  }
  const choice = isChoiceType(draft.type);
  if (!choice && isChoiceType(original.type)) patch.options = null;
  else if (choice && !sameOptions(draft.options, original.options)) patch.options = draft.options.map((option) => ({ ...option }));
  return patch;
}

/** 分值填了非法值也算有改动——保存键会只提示「分值要是数字」。 */
export function isDirty(original: QuestionDraft, draft: QuestionDraft): boolean {
  return Object.keys(draftPatch(original, draft)).length > 0 || tagsChanged(original.tags, draft.tags) || draft.score !== original.score;
}
