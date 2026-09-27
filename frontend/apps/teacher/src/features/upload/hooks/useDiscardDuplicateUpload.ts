/**
 * 同内容拦截后的「用已有的」（docs/rebuild/10f §2.3）：删掉**这次上传**的那份文档，再由页面打开
 * 已有文档的审核页。
 *
 * - 删除走审核台已有的 `deleteDocument`（`POST /documents/{id}/delete`），`mode: "with_questions"`——
 *   这份文档入队前就被拦下了，一道题都没有，整份硬删即可（不会撞 `document_has_referenced_questions`）。
 * - 成功后只失效 `qk.documents()`（前缀含单文档与审核组合），跳转留给调用方的 `mutate(…, {onSuccess})`：
 *   跳转必须是站内导航（`useNavigate`），整页跳转会清掉只在内存里的 access token。
 * - 失败不跳转：`error` 与 `variables.fileName` 交给页面，在那一行上显示原因。
 */
import { useMutation, useQueryClient } from "@tanstack/react-query";

import { qk } from "@jianti/api-client";

import { deleteDocument } from "../../review/reviewQueries";
import type { UseExistingTarget } from "../components/UploadTaskRow";

export function useDiscardDuplicateUpload() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (target: UseExistingTarget) =>
      deleteDocument(target.documentId, { mode: "with_questions" }),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: qk.documents() });
    },
  });
}
