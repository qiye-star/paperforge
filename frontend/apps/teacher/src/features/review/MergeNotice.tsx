/**
 * 右栏的「同一道题合并显示」一行 —— docs/rebuild/10f §六（决策 42「入库前看得见」、决策 43 来源标注）。
 *
 * 选中题时排在双路差异之后，三种状态互斥（服务端保证：在组里的题没有 `mergeTarget`，标过不合并的两者都没有）：
 *
 * | 状态 | 文案 | 按钮 |
 * |---|---|---|
 * | `mergeTarget` | 题库里已有同一道题（《2021答案》· 数学部分 · 第 11 题，9月27日 10:49 上传），入库后合并显示[，并改为显示这一份] | 不是同一道题 |
 * | `merge` | 已在题库合并显示，另见：每个其他来源一行（标题 + 灰字时间，主版本那份带「主版本」）[；各来源答案不一致] | 非主版本给「设为主版本」（是主版本写「本题是主版本」）；都给「拆开」 |
 * | `mergeOptOut` | 已标为不是同一道题，不会自动合并 | — |
 *
 * 来源的文字统一走 `@jianti/domain` 的 `formatQuestionSource`（题库卡片、组卷用的是同一句）；每个来源都是站内链接
 * （`reviewQuestionPath`：打开那份原卷的审核台并定位到这道题）。**只用路由内跳转**——access token 在内存里，整页跳转
 * 会把会话一起清掉。有未保存的改动时，跳走前由容器问一句（`confirmLeave`）。
 *
 * props-in / callbacks-out：落库、确认、忙碌态都在容器（`ReviewPage`）里；这里只管展示与按钮的禁用。
 */

import type { MouseEvent, ReactNode } from "react";
import { Link, useNavigate } from "react-router";
import { Crown, GitMerge, Scissors, Unlink } from "lucide-react";
import { formatQuestionSource, questionSourceDocumentTitle, questionSourceLocation } from "@jianti/domain";

import { otherQuestionSources, type ReviewQuestion, type ReviewQuestionSource } from "./reviewMachine";
import { reviewQuestionPath } from "./reviewPaths";

export interface MergeNoticeProps {
  question: Pick<ReviewQuestion, "id" | "sources" | "merge" | "mergeTarget" | "mergeOptOut">;
  /** 有合并请求在路上——按钮一律禁用，防止连点。 */
  busy?: boolean;
  /** 「不是同一道题」（入库前）/「拆开」（入库后）——同一个端点 `optOutQuestionMerge`。 */
  onOptOut: () => void;
  /** 「设为主版本」（`setQuestionMergeMain`）。 */
  onSetMain: () => void;
  /** 点来源链接、跳走之前问一句；解析为 `false` 就留在这里。不传＝直接跳。09c：改为异步（`useConfirm`）。 */
  confirmLeave?: () => Promise<boolean>;
}

/** 入库后合并那一句里的来源：「《2021答案》· 数学部分 · 第 11 题」（文档名加书名号，§六 的写法）。 */
function bracketedSourceTitle(source: ReviewQuestionSource): string {
  const location = questionSourceLocation(source);
  const name = `《${questionSourceDocumentTitle(source.documentName)}》`;
  return location ? `${name}· ${location}` : name;
}

export function MergeNotice({ question, busy = false, onOptOut, onSetMain, confirmLeave }: MergeNoticeProps) {
  const navigate = useNavigate();
  const sourceLink = (source: ReviewQuestionSource, children: ReactNode) => {
    const to = reviewQuestionPath(source.documentId, source.questionId);
    return (
      <Link
        to={to}
        data-merge-source={source.questionId}
        title="打开这份原卷的审核台，定位到这道题"
        onClick={(event: MouseEvent<HTMLAnchorElement>) => {
          if (!confirmLeave) return;
          // 带修饰键或中键 / 右键：浏览器自己开新标签页，不离开这一页，不必问。
          if (event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
          // 确认是异步的：先拦下这次跳转，教师点了「仍然打开」再走路由内跳转。
          event.preventDefault();
          void (async () => {
            if (!(await confirmLeave())) return;
            void navigate(to);
          })();
        }}
      >
        {children}
      </Link>
    );
  };

  const { merge, mergeTarget } = question;

  if (merge) {
    const others = otherQuestionSources(question);
    return (
      <section className="merge-notice merged" data-merge-notice="merged">
        <p className="merge-notice-line">
          <GitMerge size={13} aria-hidden="true" />
          <span>{others.length > 0 ? "已在题库合并显示，另见：" : "已在题库合并显示"}</span>
        </p>
        {others.length > 0 ? (
          <ul className="merge-notice-sources">
            {others.map((source) => {
              const { title, detail } = formatQuestionSource(source);
              return (
                <li key={source.questionId}>
                  {sourceLink(source, title)}
                  <small>{detail}</small>
                  {source.questionId === merge.mainQuestionId ? <em className="merge-notice-main">主版本</em> : null}
                </li>
              );
            })}
          </ul>
        ) : null}
        {merge.answersDisagree ? (
          <p className="merge-notice-warning" data-merge-answers-disagree>
            各来源答案不一致
          </p>
        ) : null}
        <div className="merge-notice-actions">
          {merge.isMain ? (
            <em className="merge-notice-main" data-merge-is-main title="题库卡片、组卷、生成变式用的都是这一份">
              本题是主版本
            </em>
          ) : (
            <button type="button" className="btn btn-small" data-merge-set-main disabled={busy} onClick={onSetMain}>
              <Crown size={13} /> 设为主版本
            </button>
          )}
          <button type="button" className="btn btn-small" data-merge-split disabled={busy} onClick={onOptOut}>
            <Scissors size={13} /> 拆开
          </button>
        </div>
      </section>
    );
  }

  if (mergeTarget) {
    const { detail } = formatQuestionSource(mergeTarget.source);
    const tail = mergeTarget.displayAfterMerge === "this" ? "，并改为显示这一份" : "";
    return (
      <section className="merge-notice target" data-merge-notice="target">
        <p className="merge-notice-line">
          <GitMerge size={13} aria-hidden="true" />
          <span>
            题库里已有同一道题（{sourceLink(mergeTarget.source, bracketedSourceTitle(mergeTarget.source))}
            {`，${detail}），入库后合并显示${tail}`}
          </span>
        </p>
        <div className="merge-notice-actions">
          <button type="button" className="btn btn-small" data-merge-opt-out disabled={busy} onClick={onOptOut}>
            <Unlink size={13} /> 不是同一道题
          </button>
        </div>
      </section>
    );
  }

  if (question.mergeOptOut) {
    return (
      <p className="merge-notice opt-out" data-merge-notice="opt-out">
        已标为不是同一道题，不会自动合并
      </p>
    );
  }

  return null;
}
