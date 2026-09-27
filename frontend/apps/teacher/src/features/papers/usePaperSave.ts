/**
 * 「保存到卷库」按钮背后的一次保存（docs/rebuild/12 §4.5，D3/R20）：新卷（`paperId` 为空）
 * 走 `POST /papers`（`useCreatePaper`），已有卷走 `PUT /papers/{id}`（`useSavePaper`，整体替换，
 * R20 后写覆盖、不做乐观锁）。
 *
 * `savedFingerprint` 用 `useState`（fix round 1：原先是 `useRef`）——`markSaved()` 需要在没有任何
 * mutation 发生的情况下也能让 `status` 立刻反映出来（打开一份已保存的卷：`hydrate` 之后直接调
 * `markSaved(paperFingerprint(state))`，界面要读到「已保存」，Task 12 靠这个决定打印按钮是否可点、
 * 离开是否要拦截确认）——这时候没有 `useCreatePaper`/`useSavePaper` 的 `isPending` 变化可以顺路
 * 触发重渲染，纯 `useRef` 赋值不会让组件重新读到新值。`useState` 让这条路径与"保存成功"共用同一套
 * 机制，不用为 `markSaved` 单独发明一个强制刷新的手段。
 */
import { useState } from "react";

import { useCreatePaper, useSavePaper, type Paper } from "@jianti/api-client";

import { deriveSaveStatus, paperFingerprint, toWriteBody, type PaperDraft, type SaveStatus } from "./paperReducer";

export interface PaperSaveController {
  /** 未保存 / 保存中… / 已保存 / 保存失败（D3）。 */
  status: SaveStatus;
  /** 当前是否有一次保存请求在途（`status === "saving"` 的等价物，UI 禁用按钮时更直接）。 */
  saving: boolean;
  /** `paperId` 为空走创建、否则走整体替换；成功后更新已保存指纹并原样返回 `PaperOut`；失败原样抛出。 */
  save: () => Promise<Paper>;
  /**
   * 不发请求、直接把某个指纹设为「已保存基线」。打开一份已有卷时用：`hydrate` 完成后立刻调
   * `markSaved(paperFingerprint(hydratedState))`，让 `status` 从一开始就是 `saved`（而不是先短暂
   * 闪一下 `dirty`）——`hydrate` 拿到的数据本身就是服务端已保存的版本，不是教师做出的改动。
   */
  markSaved: (fingerprint: string) => void;
  /**
   * 当前的「已保存基线」指纹（从没保存过的新卷为 `null`）。组卷页据此判断「草稿与已保存版本不同」来拦离开——
   * 不能只看 `status === "dirty"`：保存失败时 `status` 是 `error`，但改动同样没落库。
   */
  savedFingerprint: string | null;
}

export function usePaperSave(draft: PaperDraft): PaperSaveController {
  const [savedFingerprint, setSavedFingerprint] = useState<string | null>(null);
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
      setSavedFingerprint(fingerprintAtCall);
      return result;
    } catch (error) {
      setFailed(true);
      throw error;
    }
  }

  const status = deriveSaveStatus({
    fingerprint,
    savedFingerprint,
    hasItems: draft.items.length > 0,
    saving,
    failed,
  });

  return { status, saving, save, markSaved: setSavedFingerprint, savedFingerprint };
}
