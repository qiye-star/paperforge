/**
 * 分节标题 —— docs/plan/10 §3.6、docs/rebuild/10 §2.4c。
 *
 * 左侧题目列表里每个分节的头部：改名、改学科、标记非题目节、题目计数，以及**节内缺号 pill**。
 * props-in / callbacks-out（回调由 `QuestionList` 接成 `dispatch`，双 Context 拆分是 T18 的事）。
 *
 * 三条规则，测试各钉死一条：
 *
 * 1. **非题目节开关在该节仍有题目时禁用**（`questionCount > 0`）。reducer 的
 *    `TOGGLE_SECTION_QUESTION_FLAG` 也会拒绝这次切换（docs/plan/10 §3.2/§3.6），但控件必须
 *    先给出"为什么点不动"——只靠 reducer 静默拒绝会表现为"点了没反应"。
 * 2. **缺号 pill 是纯信息，绝不阻断入库**。它是服务端 `section_gaps()`/`missingNumbers` 的
 *    原样呈现（不在客户端重算，避免算法漂移），渲染成一个 `<span role="status">` 而不是按钮：
 *    教师可以忽略它直接入库（规格原话「教师可以忽略它直接入库」）。缺号不影响本节任何控件的
 *    可用性——header 里的 disabled 集合只由 `questionCount` 决定。
 * 3. **改学科留 null 语义**：`onChangeSubject` 收到空字符串时传 `null`（"未指定学科"），
 *    reducer 的 `SET_SECTION_SUBJECT` 接受 `string | null`。
 *
 * **「学科待确认」**（docs/rebuild/10d §四）：`section.subjectNeedsReview` 为真（分类调用判的学科与
 * 文字层候选不一致）时，学科下拉旁边挂一枚徽标。两种处理都是「一键」：点徽标＝认可当前学科
 * （`onConfirmSubject`，容器立即 PATCH）；或者直接从下拉改选（容器同样立即 PATCH）。服务端清掉标记后
 * 回执里 `subjectNeedsReview:false`，徽标随之消失。不传 `onConfirmSubject` 时徽标只作提示。
 */

import { AlertTriangle, HelpCircle } from "lucide-react";
import { subjects } from "@jianti/domain";

import type { ReviewSection } from "./reviewMachine";

export interface SectionHeaderProps {
  section: ReviewSection;
  /** 该节题目数——同时决定「非题目节」开关能否点开。 */
  questionCount: number;
  onRename: (label: string) => void;
  onChangeSubject: (subject: string | null) => void;
  onToggleQuestionSection: (isQuestionSection: boolean) => void;
  /** 认可当前学科（清掉「学科待确认」）。 */
  onConfirmSubject?: () => void;
}

const SUBJECT_REVIEW_HINT = "模型判断的学科与文字层识别的不一致：点这里认可当前学科，或从下拉里改选";

export function SectionHeader({
  section,
  questionCount,
  onRename,
  onChangeSubject,
  onToggleQuestionSection,
  onConfirmSubject,
}: SectionHeaderProps) {
  const hasQuestions = questionCount > 0;
  const hasGaps = section.missingNumbers.length > 0;

  return (
    <header className="section-header">
      <div className="section-header-top">
        <input
          className="section-name-input"
          type="text"
          aria-label="分节名称"
          value={section.label}
          onChange={(event) => onRename(event.target.value)}
        />
        <span className="pill gray section-question-count">{questionCount} 题</span>
      </div>

      <div className="section-header-meta">
        <label className="section-subject-field">
          <span>学科</span>
          <select
            aria-label="分节学科"
            value={section.subject ?? ""}
            onChange={(event) =>
              onChangeSubject(event.target.value === "" ? null : event.target.value)
            }
          >
            <option value="">未指定学科</option>
            {subjects.map((subject) => (
              <option key={subject} value={subject}>
                {subject}
              </option>
            ))}
          </select>
        </label>

        {section.subjectNeedsReview ? (
          onConfirmSubject ? (
            <button
              type="button"
              className="pill orange section-subject-review"
              data-subject-review
              title={SUBJECT_REVIEW_HINT}
              onClick={onConfirmSubject}
            >
              <HelpCircle size={11} /> 学科待确认
            </button>
          ) : (
            <span
              className="pill orange section-subject-review"
              data-subject-review
              title={SUBJECT_REVIEW_HINT}
            >
              <HelpCircle size={11} /> 学科待确认
            </span>
          )
        ) : null}

        <label className="section-question-toggle" title={hasQuestions ? "该节仍有题目，不能标记为非题目节" : undefined}>
          <input
            type="checkbox"
            checked={section.isQuestionSection}
            disabled={hasQuestions}
            onChange={(event) => onToggleQuestionSection(event.target.checked)}
          />
          题目节
        </label>

        {/*
          缺号 pill：纯信息，非阻断。⚠ 缺第 N、M 题 —— 数据来自服务端的 missingNumbers，
          客户端只做展示。绝不用它去 disable 任何东西（规格：教师可以忽略它直接入库）。
        */}
        {hasGaps ? (
          <span
            className="pill orange section-gap-pill"
            role="status"
            title="本节题号不连续；这是提示，不影响入库"
          >
            <AlertTriangle size={11} /> 缺第 {section.missingNumbers.join("、")} 题
          </span>
        ) : null}
      </div>

      {hasQuestions ? (
        <small className="section-header-hint">该节仍有题目，取消勾选前请先把题目移走</small>
      ) : null}
    </header>
  );
}
