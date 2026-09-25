// 题型联合类型与中文标签，移植自旧系统 lib/question-labels.ts + lib/types.ts。
//
// `@jianti/domain` 不能反向依赖 `@jianti/api-client`（见 domain/CLAUDE.md 依赖规则），
// 所以这里手写一份，取值必须与 @jianti/api-client 生成的
// components["schemas"]["QuestionType"] 保持一致（当前均为 "single"|"multiple"|"fill"|"answer"，
// 已核对 generated/schema.d.ts）——后端契约变了这里要跟着改，没有编译期保障，改动时务必检查。
export type QuestionType = "single" | "multiple" | "fill" | "answer";

export const typeLabels: Record<QuestionType, string> = {
  single: "单选题",
  multiple: "多选题",
  fill: "填空题",
  answer: "解答题",
};
