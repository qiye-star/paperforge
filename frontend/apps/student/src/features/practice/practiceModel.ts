/**
 * 自主练习的纯逻辑：创建请求体、错误文案、会话阶段、第二轮（自判）请求体。
 *
 * 契约（docs/plan/13 §4.1 `createPracticeSession` / `submitPractice`，R27 两轮交卷）：
 * - 一次 5~30 题，默认 10；`by_mistake` 带 `questionIds`（1~30）时后端不看 `count`；
 * - 填空归一化不匹配、且这轮没带 `selfJudgedCorrect` → 该题 `needsSelfJudge`，会话保持未结束
 *   （后端 `status = awaiting_confirm`）——这就是界面上的「等你确认」中间态；
 * - 第二轮只需给待自判的题带 `selfJudgedCorrect`（作答内容第一轮已锁定，改了也不算数）；
 * - `PracticeSessionOut.answers` 回显学生交过的作答（刷新后停在「等你确认」也看得到自己写了什么）。
 */
import {
  ApiError,
  type PracticeCreateRequest,
  type PracticeSession,
  type PracticeSubmitRequest,
  type PracticeSummary,
} from "@jianti/api-client";

/** 自主练习能选的三种方式（`assignment_retry` 只能从作业页的重练入口开始，创建接口不收）。 */
export type PracticeMode = Exclude<PracticeCreateRequest["mode"], "assignment_retry">;
export type PracticeStage = NonNullable<PracticeCreateRequest["stage"]>;

export const PRACTICE_MIN = 5;
export const PRACTICE_MAX = 30;
export const PRACTICE_DEFAULT = 10;
export const PRACTICE_COUNTS = [5, 10, 20, 30] as const;

export const MODE_LABEL: Record<PracticeMode, string> = {
  by_tag: "按知识点",
  by_mistake: "错题重做",
  random: "随机练习",
};

/** 任何一次练习会话（含作业重练）的方式名。 */
export function sessionModeLabel(mode: PracticeMode | "assignment_retry"): string {
  return mode === "assignment_retry" ? "作业重练" : MODE_LABEL[mode];
}

export const STAGE_LABEL: Record<PracticeStage, string> = { primary: "小学", middle: "初中", high: "高中" };

export interface PracticeSetup {
  mode: PracticeMode;
  tags: string[];
  subject: string | null;
  stage: PracticeStage | null;
  count: number;
}

function clampCount(count: number): number {
  return Math.min(PRACTICE_MAX, Math.max(PRACTICE_MIN, Math.round(count)));
}

/** 设置 → `POST /student/practice` 请求体。只带当前模式用得到的字段。 */
export function buildCreateBody(setup: PracticeSetup): PracticeCreateRequest {
  const count = clampCount(setup.count);
  if (setup.mode === "by_tag") return { mode: "by_tag", tags: [...setup.tags], count };
  if (setup.mode === "by_mistake") return { mode: "by_mistake", count };
  const body: PracticeCreateRequest = { mode: "random", count };
  if (setup.subject) body.subject = setup.subject;
  if (setup.stage) body.stage = setup.stage;
  return body;
}

/** 以指定错题发起「错题重做」（错题本「重做」、成绩页「去重做」）。最多 30 道。 */
export function buildMistakeRedoBody(questionIds: readonly string[]): PracticeCreateRequest {
  const ids = [...new Set(questionIds)].slice(0, PRACTICE_MAX);
  return { mode: "by_mistake", questionIds: ids, count: Math.max(PRACTICE_MIN, Math.min(PRACTICE_MAX, ids.length)) };
}

/** 只按 `error.code` 分支（frontend/CLAUDE.md 硬规则），不看 detail 文案。 */
export function practiceErrorMessage(error: unknown): string {
  if (error instanceof ApiError) {
    switch (error.code) {
      case "practice_no_questions":
        return "按这个范围没找到能练的题。换几个知识点、换个学科再试试；如果哪个范围都没有，是老师还没把题放进学校题库。";
      case "validation_failed":
        return "练习设置不太对，检查一下题量和范围再开始。";
      case "resource_not_writable":
        return "这次练习已经交过了，刷新一下看结果。";
      case "not_found":
        return "找不到这次练习，可能已经被删除了。";
      case "unauthenticated":
        return "登录过期了，请重新登录。";
      default:
        return "出了点问题，稍后再试一次。";
    }
  }
  return "网络好像断了，检查一下再试一次。";
}

export type PracticeStatus = PracticeSummary["status"];

/** 历史列表的状态标签（后端 `status`）。 */
export const STATUS_LABEL: Record<PracticeStatus, string> = {
  in_progress: "没做完",
  awaiting_confirm: "等你确认",
  completed: "已完成",
};

export type SessionPhase = "answering" | "confirming" | "finished";

/**
 * 会话阶段以后端 `status` 为准：`completed` = 已完成、`awaiting_confirm` = 等你确认、`in_progress` = 作答中。
 * 刚交完一轮、重取还没回来时 `status` 还是旧的，`results`（这轮交卷的返回值）先顶上：带了 `score` = 已完成，
 * 没带 = 等你确认。
 */
export function sessionPhase(session: Pick<PracticeSession, "status" | "results">): SessionPhase {
  if (session.status === "completed") return "finished";
  if (session.results && session.results.score !== null) return "finished";
  if (session.status === "awaiting_confirm" || session.results) return "confirming";
  return "answering";
}

/** 后端回显的作答 → 本地作答形状（按题 id）。没回显（没交过）返回空表。 */
export function echoedAnswers(answers: PracticeSession["answers"]): Record<string, LocalAnswer> {
  const out: Record<string, LocalAnswer> = {};
  for (const answer of answers ?? []) {
    const local: LocalAnswer = {};
    if (answer.choiceKeys && answer.choiceKeys.length > 0) local.choiceKeys = [...answer.choiceKeys];
    if (answer.text !== null) local.text = answer.text;
    out[answer.questionId] = local;
  }
  return out;
}

/** 第二轮请求体：只给待自判的题带学生的自判。未全部自判时返回 null（按钮保持禁用）。 */
export function buildSelfJudgeBody(
  pendingIds: readonly string[],
  judged: Readonly<Record<string, boolean | undefined>>,
): PracticeSubmitRequest | null {
  if (pendingIds.some((id) => judged[id] === undefined)) return null;
  return { answers: pendingIds.map((questionId) => ({ questionId, selfJudgedCorrect: judged[questionId] as boolean })) };
}

export interface LocalAnswer {
  choiceKeys?: string[];
  text?: string;
}

/** 第一轮请求体：只带作答了的题（没作答的后端按没做对判）。 */
export function buildFirstRoundBody(
  questionIds: readonly string[],
  answers: Readonly<Record<string, LocalAnswer | undefined>>,
): PracticeSubmitRequest {
  const out: PracticeSubmitRequest["answers"] = [];
  for (const questionId of questionIds) {
    const answer = answers[questionId];
    if (!answer) continue;
    if (answer.choiceKeys && answer.choiceKeys.length > 0) out.push({ questionId, choiceKeys: [...answer.choiceKeys] });
    else if (answer.text && answer.text.trim()) out.push({ questionId, text: answer.text });
  }
  return { answers: out };
}

export function isAnswered(answer: LocalAnswer | undefined): boolean {
  return Boolean(answer && ((answer.choiceKeys && answer.choiceKeys.length > 0) || (answer.text && answer.text.trim())));
}
