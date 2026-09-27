/**
 * 审核就绪提示条 —— docs/plan/10 §3.8、docs/rebuild/10 §2.5、验收 41~44。
 *
 * 把入库被挡下的原因（`review_not_ready` / `page_content_locked`）渲染成**可操作**的提示行——
 * 规格明确不要「操作失败」这种一句话（§2.5 原话：**不要只弹一句"操作失败"**）。
 *
 * `review_not_ready` 的 `extra` 形状由 Task 7 冻结（`_review_not_ready_error`，三个键恒在）：
 *
 * ```json
 * {
 *   "failureCode": "missing_pages",
 *   "missingPageNumbers": [3, 7],
 *   "invalidNumbers": [{ "number": "5-1", "questionId": "…" | null, "sectionId": "…" }]
 * }
 * ```
 *
 * - **缺页** → 一行「缺少第 3、7 页」+ 链接「重新上传补齐」，回到上传功能并带上同一个文档 id
 *   （`/?resume=<id>`）。
 * - **每个非法题号** → 一行，`questionId` 非空时给「跳转修正」按钮（回调 `onJumpToQuestion`，
 *   由上层接成 `SELECT_QUESTION` + `showPage`）；`questionId` 为 `null`（服务端配对不上题）时
 *   退化成纯文本，**不画按钮**——没有落点的按钮点了没反应，比一句说明更糟。
 * - **`page_content_locked`** 是另一回事（覆盖已有识别结果的页面）→ 单独一块，明确写清**这里
 *   修不了**：它不是本屏数据能改的，只能新建试卷重新上传。
 *
 * **缺号提示（`section_gaps`）绝不在这里渲染**——它已从阻断降级为提示，挂在对应分节的
 * `SectionHeader` 上（§2.4c/§2.5），教师可以忽略它直接入库。本组件不 import、也不渲染任何
 * gap pill。这个提示条也**不发起入库调用**——`POST /documents/{id}/approve` 是 T18 的编排。
 *
 * props-in / callbacks-out：吃一个 `ReviewApiError`（`state.lastApiError` 的形状）、文档 id 与
 * 一个 `onJumpToQuestion` 回调；`extra` 的字段按运行时形状解析（服务端返回的是
 * `Record<string, unknown>`），逐项做类型收窄——不盲信结构。
 *
 * **10e `pending_images`**（决策 33）：`extra.pendingImageIds` 恒在（不适用时是空数组）。每张待绑定图片一行
 * 「第 N 页 · 待绑定图片」+「定位绑定」（`onJumpToLooseImage`：定位到图并打开绑定面板）；本地已经绑定 / 忽略了的
 * 那张标「已处理」、不再给按钮——提示条要等下一次入库才刷新，不能让教师对着一张处理过的图再点一遍。页码取本地的
 * 待绑定图片（`looseImages`），本地没有那张图时只写「一张待绑定图片」。
 */

import { AlertTriangle, Lock } from "lucide-react";

import type { ReviewApiError, ReviewLooseImage } from "./reviewMachine";

export interface ReviewReadinessBannerProps {
  error: ReviewApiError;
  /** 缺页「重新上传补齐」链接要带上的文档 id。 */
  documentId: string;
  /** 非法题号「跳转修正」——上层接成 `SELECT_QUESTION` + 翻到该题所在页。 */
  onJumpToQuestion: (questionId: string) => void;
  /** 本地的待绑定图片（10e）——`pendingImageIds` 靠它解出页码与当前状态。 */
  looseImages?: Readonly<Record<string, ReviewLooseImage>>;
  /** 待绑定图片「定位绑定」——上层接成定位 + 打开绑定面板。 */
  onJumpToLooseImage?: (looseImageId: string) => void;
}

interface InvalidNumberRow {
  number: string;
  questionId: string | null;
}

/** `extra.missingPageNumbers` —— 只收数字，别的一律忽略。 */
function readMissingPages(extra: Record<string, unknown>): number[] {
  const raw = extra.missingPageNumbers;
  if (!Array.isArray(raw)) return [];
  return raw.filter((value): value is number => typeof value === "number");
}

/** `extra.invalidNumbers[].{number,questionId}` —— `questionId` 缺失/非字符串一律当 `null`。 */
function readInvalidNumbers(extra: Record<string, unknown>): InvalidNumberRow[] {
  const raw = extra.invalidNumbers;
  if (!Array.isArray(raw)) return [];
  const rows: InvalidNumberRow[] = [];
  for (const item of raw) {
    if (item == null || typeof item !== "object") continue;
    const record = item as Record<string, unknown>;
    const number = record.number;
    if (typeof number !== "string" && typeof number !== "number") continue;
    rows.push({
      number: String(number),
      questionId: typeof record.questionId === "string" ? record.questionId : null,
    });
  }
  return rows;
}

/** `extra.pendingImageIds` —— 只收字符串。 */
function readPendingImageIds(extra: Record<string, unknown>): string[] {
  const raw = extra.pendingImageIds;
  if (!Array.isArray(raw)) return [];
  return raw.filter((value): value is string => typeof value === "string");
}

export function ReviewReadinessBanner({
  error,
  documentId,
  onJumpToQuestion,
  looseImages = {},
  onJumpToLooseImage,
}: ReviewReadinessBannerProps) {
  // `page_content_locked`（覆盖已识别页面）单独一块——它不是本屏的数据能修的。
  if (error.code === "page_content_locked") {
    return (
      <section className="review-readiness-banner locked" role="alert">
        <p className="readiness-title">
          <Lock size={13} /> 页面内容已锁定
        </p>
        <p className="readiness-detail">{error.detail}</p>
        <p className="readiness-locked-note">
          这个提示条修不了它——已有识别结果的页面不能被新图片覆盖，请新建试卷重新上传。
        </p>
      </section>
    );
  }

  const missingPages = readMissingPages(error.extra);
  const invalidNumbers = readInvalidNumbers(error.extra);
  const pendingImageIds = readPendingImageIds(error.extra);
  const hasActionableRows = missingPages.length > 0 || invalidNumbers.length > 0 || pendingImageIds.length > 0;

  return (
    <section className="review-readiness-banner" role="alert">
      <p className="readiness-title">
        <AlertTriangle size={13} /> 无法完成审核
      </p>

      {hasActionableRows ? (
        <ul className="readiness-rows">
          {missingPages.length > 0 ? (
            <li className="readiness-row readiness-missing-pages">
              <span>缺少第 {missingPages.join("、")} 页</span>
              <a
                className="readiness-action"
                data-readiness-resume
                href={`/?resume=${encodeURIComponent(documentId)}`}
              >
                重新上传补齐
              </a>
            </li>
          ) : null}

          {invalidNumbers.map((item, index) => (
            <li
              // questionId 可能为 null，用它做 key 会撞车——拼上题号与序号保证唯一。
              key={`${item.questionId ?? "no-question"}-${item.number}-${index}`}
              className="readiness-row readiness-invalid-number"
              data-invalid-number={item.number}
              data-question-id={item.questionId ?? ""}
            >
              {/* 规格 mock 的「第 5 题题号非法（"5-1"）」自身例子就自相矛盾（题号其实是 "5-1"），
                  这里原样回显服务端拒绝的那个字符串，教师看到的是它真正要改的值。 */}
              <span>题号非法（{item.number}）</span>
              {item.questionId ? (
                <button
                  type="button"
                  className="readiness-action"
                  data-readiness-jump
                  onClick={() => onJumpToQuestion(item.questionId as string)}
                >
                  跳转修正
                </button>
              ) : (
                <span className="readiness-plain">请在题目列表里手动找到该题修正题号</span>
              )}
            </li>
          ))}

          {pendingImageIds.map((id) => {
            const image = looseImages[id];
            const handled = image !== undefined && image.status !== "pending";
            return (
              <li key={id} className="readiness-row readiness-pending-image" data-pending-image={id}>
                <span>{image ? `第 ${image.pageNumber} 页 · 待绑定图片` : "一张待绑定图片"}</span>
                {handled ? (
                  <span className="readiness-plain">已处理</span>
                ) : image && onJumpToLooseImage ? (
                  <button
                    type="button"
                    className="readiness-action"
                    data-readiness-loose-jump={id}
                    onClick={() => onJumpToLooseImage(id)}
                  >
                    定位绑定
                  </button>
                ) : (
                  <span className="readiness-plain">请在漏题检查条里找到它</span>
                )}
              </li>
            );
          })}
        </ul>
      ) : (
        // 其余档位（未完成识别 / 无题目 / 缺页但编号为空）没有可点的落点，退回服务端 detail。
        <p className="readiness-detail">{error.detail}</p>
      )}
    </section>
  );
}
