/**
 * 审核台的两个 Context —— docs/plan/10 §3.3。
 *
 * ```
 *   ReviewDataContext   questions/sections/pages/tags/… —— 很少变（内容变才换身份）
 *   ReviewViewContext   同一份 state 的**实时**版本 —— 拖拽每帧都换身份
 * ```
 *
 * 两个 value 由**同一个** `useReducer` 喂（`ReviewPage` 持有 reducer），拆的只是「谁看到哪一份」：
 *
 * - `PageStage`/`BoxOverlay` 订阅 **view**：它们必须逐帧看到新的 bbox。
 * - `QuestionList`/`QuestionEditor`/`DiffPanel`/`AssetGallery`/`ReviewStatusBar` 订阅 **data**：
 *   拖拽一帧都不该重渲染（几何字段被 `projectReviewState` 抹平了，见 `reviewProjection.ts`）。
 *
 * value 对象本身 `useMemo`：`dispatch` 必须一直稳定（每帧新建一个函数会让所有消费方重渲染，
 * 这正是要避免的），`state` 的身份则按上面的规则走。
 *
 * ## 为什么用「render 期 setState」而不是「ref 镜像」
 *
 * 投影需要**上一次的投影结果**做基准，天然要跨渲染保留值。`useRef` + render 期赋值在并发渲染
 * 下有一个已知缝隙：被丢弃的那次渲染也会推进 ref，回滚后基准就错了。这里改用 React 官方文档
 * 的「渲染期根据 props 调整 state」写法：`projectReviewState` 是幂等的（投影结果与输入在数据
 * 上等价 ⇒ 再投影一次得到同一个对象），所以最多多跑一轮渲染就会收敛，且并发回滚时 React 会
 * 用被重置的 state 重跑——不会留下错误的基准。数据变化是点击级频率，多一轮渲染无感。
 */

import { createContext, useContext, useMemo, useState, type Dispatch, type ReactNode } from "react";

import { projectReviewState } from "./reviewProjection";
import type { ReviewAction, ReviewState } from "./reviewMachine";

export interface ReviewContextValue {
  state: ReviewState;
  dispatch: Dispatch<ReviewAction>;
}

const ReviewDataContext = createContext<ReviewContextValue | null>(null);
const ReviewViewContext = createContext<ReviewContextValue | null>(null);

ReviewDataContext.displayName = "ReviewDataContext";
ReviewViewContext.displayName = "ReviewViewContext";

export interface ReviewStateProvidersProps {
  state: ReviewState;
  dispatch: Dispatch<ReviewAction>;
  children: ReactNode;
}

/** 两个 Provider 一次装好——它们必须成对出现，分开用只会得到「找不到 Provider」的运行时错误。 */
export function ReviewStateProviders({ state, dispatch, children }: ReviewStateProvidersProps) {
  const [dataState, setDataState] = useState(state);
  const projected = projectReviewState(dataState, state);
  if (projected !== dataState) setDataState(projected);

  const dataValue = useMemo<ReviewContextValue>(
    () => ({ state: projected, dispatch }),
    [projected, dispatch],
  );
  const viewValue = useMemo<ReviewContextValue>(() => ({ state, dispatch }), [state, dispatch]);

  return (
    <ReviewDataContext.Provider value={dataValue}>
      <ReviewViewContext.Provider value={viewValue}>{children}</ReviewViewContext.Provider>
    </ReviewDataContext.Provider>
  );
}

/** 数据侧（很少变）——题目列表、编辑器、差异面板、资产画廊、状态条都用这个。 */
export function useReviewData(): ReviewContextValue {
  const value = useContext(ReviewDataContext);
  if (!value) throw new Error("useReviewData 必须在 <ReviewStateProviders> 内使用");
  return value;
}

/** 视图侧（每帧都变）——只有页面舞台与框选叠层该用这个。 */
export function useReviewView(): ReviewContextValue {
  const value = useContext(ReviewViewContext);
  if (!value) throw new Error("useReviewView 必须在 <ReviewStateProviders> 内使用");
  return value;
}

/**
 * 视图侧，但没有 Provider 时返回 `null` 而不是抛错。
 *
 * 给挂在数据侧组件**里面**、却必须逐帧跟着几何走的那一小块用（10e：`QuestionEditor` 的框选数字微调）：数据侧的
 * 题目对象被 `projectReviewState` 抹掉了几何差异，拿它的 bbox 画输入框，拖完框数字不动、敲一个数进去又被弹回旧值。
 * 只让这一小块订阅视图侧，整个编辑器仍不随拖拽帧重渲染。组件单测不装 Provider 时退回 props 里的题目。
 */
export function useOptionalReviewView(): ReviewContextValue | null {
  return useContext(ReviewViewContext);
}
