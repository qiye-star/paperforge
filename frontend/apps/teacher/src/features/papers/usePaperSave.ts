/**
 * 「保存到卷库」按钮背后的一次保存（docs/rebuild/12 §4.5，D3/R20）：新卷（`paperId` 为空）
 * 走 `POST /papers`（`useCreatePaper`），已有卷走 `PUT /papers/{id}`（`useSavePaper`，整体替换，
 * R20 后写覆盖、不做乐观锁）。
 *
 * `savedFingerprintRef` 用 `useRef` 而不是 `useState`——它只是`deriveSaveStatus` 的一个输入，
 * 真正驱动界面重渲染的是 `useCreatePaper`/`useSavePaper` 的 `isPending`（保存中）与本地 `failed`
 * 状态（保存失败）的变化；保存成功那次状态变化本身就会触发重渲染，写 ref 的时机（`mutateAsync`
 * resolve 之后、`save()` 的 await 恢复时）先于那次重渲染真正 flush，所以下一次渲染读到的已经是
 * 更新后的指纹——不需要额外的 `useState` 来"通知"它变了。
 */
import { useRef, useState } from "react";

import { useCreatePaper, useSavePaper, type Paper } from "@jianti/api-client";

import { deriveSaveStatus, paperFingerprint, toWriteBody, type PaperDraft, type SaveStatus } from "./paperReducer";

export interface PaperSaveController {
  /** 未保存 / 保存中… / 已保存 / 保存失败（D3）。 */
  status: SaveStatus;
  /** 当前是否有一次保存请求在途（`status === "saving"` 的等价物，UI 禁用按钮时更直接）。 */
  saving: boolean;
  /** `paperId` 为空走创建、否则走整体替换；成功后更新已保存指纹并原样返回 `PaperOut`；失败原样抛出。 */
  save: () => Promise<Paper>;
}

export function usePaperSave(draft: PaperDraft): PaperSaveController {
  const savedFingerprintRef = useRef<string | null>(null);
  const [failed, setFailed] = useState(false);
  const createMutation = useCreatePaper();
  const saveMutation = useSavePaper();

  const saving = createMutation.isPending || saveMutation.isPending;
  const fingerprint = paperFingerprint(draft);

  async function save(): Promise<Paper> {
    setFailed(false);
    // 保存期间草稿理论上不会再变（界面按 saving 状态禁用编辑），这里取调用时刻的指纹快照，
    // 避免 await 期间闭包读到的 `draft` 与请求体不一致。
    const fingerprintAtCall = fingerprint;
    const body = toWriteBody(draft);
    try {
      const result = draft.paperId
        ? await saveMutation.mutateAsync({ paperId: draft.paperId, body })
        : await createMutation.mutateAsync({ ...body, folderId: draft.folderId });
      savedFingerprintRef.current = fingerprintAtCall;
      return result;
    } catch (error) {
      setFailed(true);
      throw error;
    }
  }

  const status = deriveSaveStatus({
    fingerprint,
    savedFingerprint: savedFingerprintRef.current,
    hasItems: draft.items.length > 0,
    saving,
    failed,
  });

  return { status, saving, save };
}
