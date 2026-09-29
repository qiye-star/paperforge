/**
 * 「有作业码？」：输入老师给的 8 位作业码，只领这一份作业（不进班级）。成功后直接进作答页；
 * 码无效 / 被老师关闭是同一个提示（服务端不区分，不给猜码的人线索）。只按 `error.code` 分支。
 */
import { ApiError, useJoinAssignmentByCode } from "@jianti/api-client";
import { KeyRound } from "lucide-react";
import { useState, type FormEvent } from "react";
import { useNavigate } from "react-router";

export function joinErrorMessage(error: unknown): string {
  if (error instanceof ApiError) {
    if (error.code === "assignment_code_invalid") return "这个作业码不对，或者老师已经关闭了。请和老师再确认一下。";
    if (error.code === "student_not_linked") return "你的账号还没有关联学生档案，请先联系老师。";
  }
  return "没能领到作业，稍后再试一次。";
}

export function JoinByCode() {
  const navigate = useNavigate();
  const join = useJoinAssignmentByCode();
  const [code, setCode] = useState("");
  const [error, setError] = useState<string | null>(null);

  function submit(event: FormEvent) {
    event.preventDefault();
    const value = code.trim();
    if (!value || join.isPending) return;
    setError(null);
    join.mutate(value, {
      onSuccess: (result) => navigate(`/assignments/${encodeURIComponent(result.submissionId)}`),
      onError: (reason) => setError(joinErrorMessage(reason)),
    });
  }

  return (
    <form className="card sa-join" onSubmit={submit} data-join-by-code>
      <KeyRound size={18} aria-hidden="true" />
      <label htmlFor="sa-join-code">有作业码？</label>
      <input
        id="sa-join-code"
        className="sa-join-input"
        value={code}
        maxLength={32}
        autoComplete="off"
        autoCapitalize="characters"
        spellCheck={false}
        placeholder="输入老师给的 8 位码"
        onChange={(event) => setCode(event.target.value)}
      />
      <button type="submit" className="btn btn-act" disabled={!code.trim() || join.isPending}>
        {join.isPending ? "正在领取…" : "领取作业"}
      </button>
      {error ? (
        <p className="sl-error sa-join-error" role="alert" data-join-error>
          {error}
        </p>
      ) : null}
    </form>
  );
}
