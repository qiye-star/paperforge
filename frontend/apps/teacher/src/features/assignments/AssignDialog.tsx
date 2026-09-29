/**
 * 「布置为作业」对话框（docs/plan/13 Task 14）：从卷库详情栏打开。
 *
 * - 字段：标题（默认卷名，1~120 字）、班级（多选，只列**我任教**且未归档的班级——学校管理员的班级列表是全租户，
 *   按 `myRole` 再筛一次）、截止时间（可不填）、作答方式（在线 / 拍照 / 两者）、多选题部分分开关。
 * - 打开即调 `previewAssignment`：有 N 道题没有标准答案时给出琥珀提示，必须勾「我已知晓」才能布置；
 *   服务端 409 `assignment_missing_answers`（预览之后卷子被改过、或并发）落到**同一条**提示上，N 取 `extra.missingAnswerCount`，
 *   并把「我已知晓」清掉让老师重新确认。只按 `error.code` 分支。
 * - 成功：Toast（结果反馈）+ 站内跳到 `/assignments/:id`（批改台由另一任务落地）。
 * - 文案不写「AI」，写「自动给分」（09b 增补）。
 *
 * 调用方只在要打开时才挂载本组件（`useToast` 需要 `UiProviders`，卷库其余部分不依赖它）。
 */
import { useId, useMemo, useState } from "react";
import { Link, useNavigate } from "react-router";
import { Checkbox, Dialog, LoopMark, SegmentedControl, useToast } from "@jianti/ui";
import { useAssignmentPreview, useClasses, useCreateAssignment } from "@jianti/api-client";

import {
  RETRY_MODE_OPTIONS,
  RETRY_REVEAL_OPTIONS,
  type RetryMode,
  type RetryReveal,
} from "../grading/retryModel";

import {
  ANSWER_MODE_LABELS,
  ASSIGNMENT_CLASS_MAX,
  ASSIGNMENT_TITLE_MAX,
  describeAssignmentError,
  dueInputToIso,
  missingAnswersFromError,
  type AnswerMode,
} from "./assignmentModel";

import "./assignments.css";

export interface AssignDialogProps {
  paper: { id: string; title: string };
  onClose: () => void;
}

const ANSWER_MODE_OPTIONS = (["online", "photo", "both"] as const).map((value) => ({
  value,
  label: ANSWER_MODE_LABELS[value],
}));

export function AssignDialog({ paper, onClose }: AssignDialogProps) {
  const navigate = useNavigate();
  const toast = useToast();
  const titleId = useId();
  const dueId = useId();

  const previewQuery = useAssignmentPreview(paper.id);
  const classesQuery = useClasses(false);
  const create = useCreateAssignment();

  const [title, setTitle] = useState(paper.title.slice(0, ASSIGNMENT_TITLE_MAX));
  const [classIds, setClassIds] = useState<string[]>([]);
  const [due, setDue] = useState("");
  const [answerMode, setAnswerMode] = useState<AnswerMode>("online");
  const [partialCredit, setPartialCredit] = useState(false);
  // 13c：交后重练，缺省开、发布成绩后公布答案、用原题。
  const [retryEnabled, setRetryEnabled] = useState(true);
  const [retryReveal, setRetryReveal] = useState<RetryReveal>("after_published");
  const [retryMode, setRetryMode] = useState<RetryMode>("original");
  const [acknowledged, setAcknowledged] = useState(false);
  const [serverMissing, setServerMissing] = useState<number | null>(null);
  const [localError, setLocalError] = useState<string | null>(null);

  const classes = useMemo(
    () => (classesQuery.data ?? []).filter((klass) => !klass.archived && klass.myRole != null),
    [classesQuery.data],
  );

  const preview = previewQuery.data;
  const missingCount = Math.max(serverMissing ?? 0, preview?.missingAnswerCount ?? 0);
  const needsAck = missingCount > 0;
  const pending = create.isPending;
  const serverError = create.error && missingAnswersFromError(create.error) === null ? create.error : null;

  const trimmedTitle = title.trim();
  const canSubmit =
    !pending &&
    !previewQuery.isLoading &&
    trimmedTitle.length > 0 &&
    classIds.length > 0 &&
    classIds.length <= ASSIGNMENT_CLASS_MAX &&
    (!needsAck || acknowledged);

  function toggleClass(classId: string, next: boolean) {
    setClassIds((current) => (next ? [...current, classId] : current.filter((id) => id !== classId)));
  }

  function requestClose() {
    if (!pending) onClose();
  }

  function submit() {
    if (!canSubmit) return;
    const dueAt = dueInputToIso(due);
    if (dueAt && new Date(dueAt).getTime() <= Date.now()) {
      setLocalError("截止时间已经过去，请重新选择");
      return;
    }
    setLocalError(null);
    // 班级按列表顺序提交：同时在几个班里的学生只在 classIds 最靠前的班下建一份提交（R16）。
    const ordered = classes.map((klass) => klass.id).filter((id) => classIds.includes(id));
    create.mutate(
      {
        paperId: paper.id,
        title: trimmedTitle,
        classIds: ordered,
        dueAt,
        answerMode,
        partialCreditMultiple: partialCredit,
        retryEnabled,
        retryReveal,
        retryQuestionMode: retryMode,
        acknowledgeMissingAnswers: needsAck && acknowledged,
      },
      {
        onSuccess: (assignment) => {
          toast({ kind: "done", text: `已布置「${assignment.title}」，作业码 ${assignment.code}` });
          navigate(`/assignments/${encodeURIComponent(assignment.id)}`);
        },
        onError: (err) => {
          const missing = missingAnswersFromError(err);
          if (missing !== null) {
            setServerMissing(missing);
            setAcknowledged(false);
          }
        },
      },
    );
  }

  return (
    <Dialog
      open
      onClose={requestClose}
      title="布置为作业"
      description={`试卷：${paper.title}`}
      size="md"
      className="assign-dialog"
      dismissible={!pending}
      footer={
        <>
          <button type="button" className="btn" disabled={pending} onClick={requestClose}>
            取消
          </button>
          <button type="button" className="btn btn-primary assign-submit" disabled={!canSubmit} onClick={submit}>
            {pending ? <LoopMark size={16} animated tone="current" /> : null}
            布置
          </button>
        </>
      }
    >
      <div className="assign-form">
        <label className="assign-field" htmlFor={titleId}>
          <span>作业标题</span>
          <input
            id={titleId}
            className="input"
            value={title}
            maxLength={ASSIGNMENT_TITLE_MAX}
            onChange={(event) => setTitle(event.target.value)}
          />
        </label>

        <fieldset className="assign-field assign-classes">
          <legend>布置给</legend>
          {classesQuery.isLoading ? (
            <p className="field-hint">正在加载班级…</p>
          ) : classesQuery.isError ? (
            <p className="field-error" role="alert">
              班级加载失败：{describeAssignmentError(classesQuery.error)}
            </p>
          ) : classes.length === 0 ? (
            <p className="field-hint assign-no-class">
              还没有你任教的班级。<Link to="/classes">去建班级</Link>
            </p>
          ) : (
            <div className="assign-class-list">
              {classes.map((klass) => (
                <Checkbox
                  key={klass.id}
                  className="assign-class"
                  checked={classIds.includes(klass.id)}
                  onChange={(next) => toggleClass(klass.id, next)}
                  label={
                    <>
                      {klass.name}
                      <small>{klass.studentCount} 人</small>
                    </>
                  }
                />
              ))}
            </div>
          )}
          {classIds.length > ASSIGNMENT_CLASS_MAX && (
            <p className="field-error">一次最多布置给 {ASSIGNMENT_CLASS_MAX} 个班</p>
          )}
        </fieldset>

        <div className="assign-row">
          <label className="assign-field" htmlFor={dueId}>
            <span>截止时间（可不填）</span>
            <input
              id={dueId}
              type="datetime-local"
              className="input"
              value={due}
              onChange={(event) => {
                setDue(event.target.value);
                setLocalError(null);
              }}
            />
          </label>
          <div className="assign-field">
            <span>作答方式</span>
            <SegmentedControl
              id="assign-answer-mode"
              role="radiogroup"
              ariaLabel="作答方式"
              value={answerMode}
              options={ANSWER_MODE_OPTIONS}
              onChange={setAnswerMode}
            />
          </div>
        </div>

        <Checkbox
          className="assign-partial"
          checked={partialCredit}
          onChange={setPartialCredit}
          label="多选题少选（选对一部分、没有错选）给一半分"
        />

        <fieldset className="assign-field assign-retry">
          <legend>交后重练</legend>
          <Checkbox
            checked={retryEnabled}
            onChange={setRetryEnabled}
            label="学生交卷、答案公布后，可以重复练习这份作业（不计入作业成绩）"
          />
          {retryEnabled ? (
            <div className="assign-retry-options">
              <div>
                <span>答案何时对学生可见</span>
                <SegmentedControl
                  id="assign-retry-reveal"
                  role="radiogroup"
                  ariaLabel="答案何时对学生可见"
                  value={retryReveal}
                  options={RETRY_REVEAL_OPTIONS}
                  onChange={setRetryReveal}
                />
              </div>
              <div>
                <span>重练用的题</span>
                <SegmentedControl
                  id="assign-retry-mode"
                  role="radiogroup"
                  ariaLabel="重练用的题"
                  value={retryMode}
                  options={RETRY_MODE_OPTIONS}
                  onChange={setRetryMode}
                />
              </div>
              <p className="field-hint">答案公布之前学生不能重练；换题会从学校题库里找相似的题。</p>
            </div>
          ) : null}
        </fieldset>

        <div className="assign-preview" aria-live="polite">
          {previewQuery.isLoading ? (
            <p className="field-hint">正在检查试卷的标准答案…</p>
          ) : previewQuery.isError ? (
            <p className="field-hint warn">没能检查试卷的标准答案：{describeAssignmentError(previewQuery.error)}</p>
          ) : null}
          {needsAck && (
            <div className="assign-missing" role="note">
              <p>
                本卷有 <b>{missingCount}</b> 道题没有标准答案，客观题将无法自动判分，需全部人工或自动给分后人工打分
                {preview && preview.missingAnswerNumbers.length > 0 && serverMissing === null ? (
                  <>（第 {preview.missingAnswerNumbers.join("、")} 题）</>
                ) : null}
                。
              </p>
              <Checkbox
                className="assign-ack"
                checked={acknowledged}
                onChange={setAcknowledged}
                label="我已知晓"
              />
            </div>
          )}
          {preview && preview.subjectiveCount > 0 && (
            <p className="field-hint assign-subjective">约 {preview.subjectiveCount} 道主观题将自动给分，老师复核后再发布。</p>
          )}
        </div>

        {(localError || serverError) && (
          <p className="error" role="alert">
            {localError ?? describeAssignmentError(serverError)}
          </p>
        )}
      </div>
    </Dialog>
  );
}
