/**
 * 审核台里的折叠块（`<details>`）—— docs/rebuild/10d §二.5「解析与图片资产折叠」「已一致组」。
 *
 * 为什么不直接写 `<details open={…}>`：受控的 `open` 一旦从 true 变回 false，React 会把教师亲手展开
 * 的块又合上（例如在差异面板里裁决完解析，`analysis` 那条差异不再「未处理」，解析块就被收起来了）。
 * 这里把 `open` 当成组件自己的 state，只接受两种外部输入：
 *
 * - `initialOpen`：挂载时的初值。**不跨题记忆**——调用方用 `key={question.id}` 让每道题重新挂载，
 *   每次都回到默认（10d：「每次都默认折叠」）。
 * - `revealKey`：**变成一个新的非空值**的那一刻展开——「已一致」组传「组里被选中的题 id」（键盘切题
 *   切进组里、或在组里从一题切到另一题，都要让教师看得见选中项），图片资产传「被选中的资产 id」。
 *   挂载时的值不算「变」——所以「已一致」组在首屏照旧默认折叠，哪怕选中的第一题就在里面
 *   （docs/rebuild/10 §2.4b 的既有规则）。它永远不会让块自动合上。
 *
 * 用「渲染期根据 props 调整 state」而不是 effect 追踪变化：effect 会让展开晚一帧，列表的
 * `scrollIntoView` 就滚到一个还没展开、高度为 0 的位置上。
 */

import { useState, type MouseEvent, type ReactNode } from "react";
import { Collapse } from "@jianti/ui";

export interface DisclosureProps {
  className?: string;
  summary: ReactNode;
  children: ReactNode;
  /** 挂载时是否展开（默认否）。 */
  initialOpen?: boolean;
  /** 变成新的非空值时展开（挂载时不触发，永不自动合上）。 */
  revealKey?: string | null;
  /** 透传到 `<details>` 上的测试/样式钩子。 */
  dataKey?: string;
}

/**
 * 09c §9.1：展开收起走 `Collapse`（`keepMounted`——`revealKey` 要求内容一直挂着，列表的 `scrollIntoView`
 * 才找得到折叠组里的题）。`<details>` 外壳保留（测试与样式按它找元素）：点 summary 时自己接管开合，
 * 收起动画播完之前 `<details>` 保持打开，`Collapse` 收完再真正合上。
 */
export function Disclosure({
  className,
  summary,
  children,
  initialOpen = false,
  revealKey = null,
  dataKey,
}: DisclosureProps) {
  const [open, setOpen] = useState(initialOpen);
  const [closing, setClosing] = useState(false);
  const [lastRevealKey, setLastRevealKey] = useState(revealKey);
  if (revealKey !== lastRevealKey) {
    setLastRevealKey(revealKey);
    if (revealKey !== null && !open) {
      setOpen(true);
      setClosing(false);
    }
  }
  const onSummaryClick = (event: MouseEvent<HTMLElement>) => {
    event.preventDefault();
    if (open) {
      setOpen(false);
      setClosing(true);
    } else {
      setOpen(true);
      setClosing(false);
    }
  };
  return (
    <details
      className={className}
      open={open || closing}
      data-disclosure={dataKey}
      onToggle={(event) => {
        // 外部直接改了 DOM 的开合（键盘、脚本）→ 同步回 state（否则下一次渲染会把 DOM 的开合状态改回去）。
        const next = event.currentTarget.open;
        if (next && !open) {
          setOpen(true);
          setClosing(false);
        } else if (!next && (open || closing)) {
          setOpen(false);
          setClosing(false);
        }
      }}
    >
      <summary onClick={onSummaryClick}>{summary}</summary>
      <Collapse open={open} keepMounted onExited={() => setClosing(false)}>
        {children}
      </Collapse>
    </details>
  );
}
