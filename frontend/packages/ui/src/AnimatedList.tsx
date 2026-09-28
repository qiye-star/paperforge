/**
 * 09c §4.5 / 规则 2：列表只在这一页**第一次**拿到数据时错峰出现（每条 24ms、最多 8 条、单条 220ms），之后的刷新、
 * 翻页、筛选只做重排（layout="position"）与进出场淡入淡出。staggerKey 换了视为新的一页（比如换了文件夹）。
 */
import { AnimatePresence, m, useReducedMotion, type TargetAndTransition } from "motion/react";
import { createContext, useContext, useEffect, useRef, type ComponentPropsWithoutRef, type ReactNode } from "react";

import { ease, exitTransition, spring } from "./motion";

export const StaggerContext = createContext<{ stagger: boolean }>({ stagger: false });

const STAGGER_STEP = 0.024;
const STAGGER_LIMIT = 8;
const ITEM_DURATION = 0.22;

/** 这个 key 第一次 hasData 的那一次渲染返回 true；提交之后记下来，以后恒为 false。 */
export function useFirstDataStagger(key: string, hasData: boolean): boolean {
  const done = useRef(new Set<string>());
  const stagger = hasData && !done.current.has(key);
  useEffect(() => {
    if (hasData) done.current.add(key);
  }, [key, hasData]);
  return stagger;
}

export interface AnimatedListProps {
  children: ReactNode;
  staggerKey: string;
  hasData: boolean;
  className?: string;
  as?: "div" | "ul" | "ol";
}

export function AnimatedList({ children, staggerKey, hasData, className, as = "div" }: AnimatedListProps) {
  const stagger = useFirstDataStagger(staggerKey, hasData);
  const Tag = as;
  return (
    <StaggerContext.Provider value={{ stagger }}>
      <Tag className={className}>
        <AnimatePresence initial mode="popLayout">{children}</AnimatePresence>
      </Tag>
    </StaggerContext.Provider>
  );
}

type ItemTag = "div" | "li" | "article";

export type AnimatedItemProps = {
  index: number;
  as?: ItemTag;
  /** 默认 true：位置变化时滑到新位置。 */
  layout?: boolean;
  /** 覆盖默认的淡出退场（如选中文件清单「移除时右滑淡出」）；减少动态效果时只保留 opacity。 */
  exit?: TargetAndTransition;
  children: ReactNode;
} & Omit<
  ComponentPropsWithoutRef<"div">,
  "children" | "onDrag" | "onDragStart" | "onDragEnd" | "onAnimationStart" | "onAnimationEnd" | "onAnimationIteration"
>;

const TAGS = { div: m.div, li: m.li, article: m.article } as const;

export function AnimatedItem({ index, as = "div", layout = true, exit, children, ...rest }: AnimatedItemProps) {
  const { stagger } = useContext(StaggerContext);
  const reduce = useReducedMotion();
  const delay = stagger && index < STAGGER_LIMIT ? index * STAGGER_STEP : 0;
  const Tag = TAGS[as] as typeof m.div;
  return (
    <Tag
      layout={layout ? "position" : undefined}
      initial={{ opacity: 0, y: reduce ? 0 : 6 }}
      animate={{ opacity: 1, y: 0, transition: reduce ? { duration: 0.1 } : { duration: ITEM_DURATION, ease: ease.out, delay } }}
      exit={exit && !reduce ? { transition: exitTransition.fade, ...exit } : { opacity: 0, transition: exitTransition.fade }}
      transition={spring.snappy}
      {...rest}
    >
      {children}
    </Tag>
  );
}
