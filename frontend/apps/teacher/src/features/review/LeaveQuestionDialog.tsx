/**
 * 离开一道「还没保存并通过」的题时的提示（审核台左侧列表点了别的题）。
 *
 * 三个出口，含义各不相同，所以不用只有「确定 / 取消」的 `useConfirm`：
 *  - **留在这题**（Esc / 点遮罩 / 右上角 × 也是它）：什么都不发生，继续处理这道题；
 *  - **直接切换**：不保存、不通过，直接去点的那道题。这道题的修改仍然留在草稿里（顶栏会显示「有 N 道题未保存」），
 *    之后可以用顶部「保存」统一落库，不会丢；
 *  - **保存并通过**：这道题落库并标为通过，成功后再切过去；失败则留在这题，错误贴在编辑器上方。
 *
 * 纯展示：保存 / 切换由容器注入。
 */
import { Dialog } from "@jianti/ui";

export interface LeaveQuestionDialogProps {
  open: boolean;
  /** 被离开的那道题的题号，写进提示里。 */
  questionNumber: string;
  /** 有没有保存的修改。 */
  dirty: boolean;
  /** 是否已经通过（入库）。 */
  approved: boolean;
  /** 「保存并通过」进行中：三个按钮都禁用，防止重复提交。 */
  busy: boolean;
  onStay: () => void;
  onDiscard: () => void;
  onSaveAndApprove: () => void;
}

export function LeaveQuestionDialog({
  open,
  questionNumber,
  dirty,
  approved,
  busy,
  onStay,
  onDiscard,
  onSaveAndApprove,
}: LeaveQuestionDialogProps) {
  const reasons = [dirty ? "有未保存的修改" : null, approved ? null : "还没有通过审核"].filter(Boolean).join("，且");
  return (
    <Dialog
      open={open}
      onClose={() => {
        if (!busy) onStay();
      }}
      dismissible={!busy}
      title="这道题还没有保存并通过"
      description={`第 ${questionNumber} 题${reasons}。要先保存并通过它，再去看别的题吗？`}
      size="sm"
      className="leave-question-dialog"
      footer={
        <>
          <button type="button" className="btn" data-leave-stay disabled={busy} onClick={onStay}>
            留在这题
          </button>
          <button type="button" className="btn" data-leave-discard disabled={busy} onClick={onDiscard}>
            直接切换
          </button>
          <button type="button" className="btn btn-primary" data-leave-save disabled={busy} onClick={onSaveAndApprove}>
            {busy ? "保存中…" : approved ? "保存" : "保存并通过"}
          </button>
        </>
      }
    >
      <p className="muted" style={{ margin: 0 }}>
        选「直接切换」时，这道题的修改不会丢，仍保留为草稿；之后可以点顶部「保存」统一保存。
      </p>
    </Dialog>
  );
}
