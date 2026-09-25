/**
 * `AnswerImportDialog` 的可搜索题目下拉框的数据源——docs/plan/10 §2.6。
 *
 * 未匹配题号要人工绑定到一道具体题目，`/bind` 端点要的是 `questionId`，所以教师得先从**这份
 * 文档已有的题目**里挑。题目从哪里来：`GET /documents/{id}/review`（审核组合 GET）返回
 * `sections[].questions[]`，就是这份卷当前的全部题目（含未审核的——修复项 #1 明确允许对未审核
 * 的题目补答案，绑定同理没有任何 status 门槛）。
 *
 * 用 `qk.documentReview(id)` 作 key 前缀（追加 `"answer-options"`）：审核工作台（14 阶段）
 * 失效 `qk.documentReview(id)` 时，这个下拉框的缓存一并失效，不需要为它维护第二套 key。
 *
 * 取数走 `apiFetchJson`（带 Bearer / X-Tenant-Id / RFC7807 错误），**不是**裸 `fetch`——
 * `features/upload/` 里唯一合法绕过 `apiFetch` 的地方是 MinIO 预签名直传（见 `pipelineIo.ts`）。
 */
import { useQuery } from "@tanstack/react-query";

import { apiFetchJson, qk, type components } from "@jianti/api-client";

type DocumentReviewOut = components["schemas"]["DocumentReviewOut"];

/** 下拉框的一项：绑定只需要 id，其余三项是给人看的搜索/辨识信息。 */
export interface AnswerQuestionOption {
  id: string;
  number: string;
  sectionLabel: string;
  /** 题干原文——搜索下拉框要对它做包含匹配，展示时截断。 */
  stem: string;
}

/** 下拉框最多渲染的选项数——题目多时截断，避免一次渲染上千个 `<option>`。 */
export const MAX_QUESTION_OPTIONS = 50;

/**
 * 过滤 + 截断下拉框选项——搜索匹配题号 / 分节名 / 题干（大小写不敏感、去首尾空白），最多返回
 * `MAX_QUESTION_OPTIONS` 条。这是"可搜索下拉框"里唯一一段会算错的逻辑，提成纯函数单测覆盖
 * （findings fix round 2，finding #6：此前它散在组件里，测试够不着）。
 */
export function filterQuestionOptions(
  options: readonly AnswerQuestionOption[],
  query: string,
): AnswerQuestionOption[] {
  const keyword = query.trim().toLowerCase();
  const matched = keyword
    ? options.filter((option) =>
        `${option.number} ${option.sectionLabel} ${option.stem}`.toLowerCase().includes(keyword),
      )
    : options;
  return matched.slice(0, MAX_QUESTION_OPTIONS);
}

/** 把审核组合 GET 的分节树拍平成一维选项列表（顺序即分节顺序 + 节内题目顺序）。 */
export function flattenReviewQuestions(review: DocumentReviewOut): AnswerQuestionOption[] {
  const options: AnswerQuestionOption[] = [];
  for (const section of review.sections) {
    for (const question of section.questions) {
      options.push({
        id: question.id,
        number: question.number,
        sectionLabel: section.label,
        stem: question.stem,
      });
    }
  }
  return options;
}

export async function fetchAnswerQuestionOptions(
  documentId: string,
): Promise<AnswerQuestionOption[]> {
  const review = await apiFetchJson<DocumentReviewOut>(
    `/documents/${encodeURIComponent(documentId)}/review`,
  );
  return flattenReviewQuestions(review);
}

export function useAnswerQuestionOptions(documentId: string | null | undefined) {
  return useQuery({
    queryKey: [...qk.documentReview(documentId ?? ""), "answer-options"] as const,
    queryFn: () => fetchAnswerQuestionOptions(documentId as string),
    enabled: Boolean(documentId),
    // 这是一个人工绑定用的辅助列表：取不到就退化成"只列未匹配题号、暂不能绑定"，
    // 不该重试到把对话框卡住。真正的错误提示由 `/bind` 那次调用负责。
    retry: false,
  });
}
