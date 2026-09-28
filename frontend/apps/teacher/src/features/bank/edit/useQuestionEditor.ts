/**
 * 09c §7.9：保存 = PATCH（只发改过的字段，不发 status）→ 标签有变化时 PUT tags（名字来自本学科目录与题上已有的标签）。
 * 结束后（**成功或失败都**）失效题库总览（服务端权威，不手改缓存）、这道题的详情与所在文档的审核数据：PATCH 成功而
 * PUT tags 失败时，题目其实已经改了，列表不能停在旧内容上。失败原样抛给调用方（按 error.code 翻译）。
 */
import { invalidateBank, putQuestionTags, qk, type QuestionDetail } from "@jianti/api-client";
import { useMutation, useQueryClient } from "@tanstack/react-query";

import { patchQuestion } from "../../review/reviewQueries";
import { draftPatch, tagsChanged, type QuestionDraft } from "./questionDraft";

export interface SaveQuestionEditInput {
  question: QuestionDetail;
  original: QuestionDraft;
  draft: QuestionDraft;
}

export function useSaveQuestionEdit() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (input: SaveQuestionEditInput) => {
      const patch = draftPatch(input.original, input.draft);
      if (Object.keys(patch).length > 0) await patchQuestion(input.question.id, patch);
      if (tagsChanged(input.original.tags, input.draft.tags)) await putQuestionTags(input.question.id, input.draft.tags);
      return input.question.id;
    },
    onSettled: (_questionId, _error, input) => {
      invalidateBank(queryClient);
      void queryClient.invalidateQueries({ queryKey: qk.question(input.question.id) });
      void queryClient.invalidateQueries({ queryKey: qk.documentReview(input.question.documentId) });
      void queryClient.invalidateQueries({ queryKey: qk.tags() });
    },
  });
}
