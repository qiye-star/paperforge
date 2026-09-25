/**
 * 连续滚动的页面列 —— docs/plan/10 §3.1/§3.3、docs/rebuild/10 §2.3。
 *
 * 旧 `ReviewWorkspace.tsx` 的五个 ref 里有三个搬到这里，原因和当初一样（§3.3 逐条给了理由），
 * 因此它们**必须是 ref、不能进 reducer**：
 *
 * 1. `stageRef`（旧 `sourceStageRef`）——滚动容器本身。
 * 2. `pageRefs`——逐页 DOM 节点注册表。注册表天然是 DOM 的事，放进 reducer state 只会让
 *    每次 render 都产生一个新的 Map、把 React 的 diff 搅乱。
 * 3. `scrollUnlockTimerRef`——程序化跳页的解锁计时器。它必须在 `showPage` 里**同步**
 *    `clearTimeout`：连续快速点击翻页时，上一次跳页排的解锁计时器还没到点，状态驱动的 effect
 *    cleanup 追不上这个节奏，只有同步清除才压得住。
 * 4. `programmaticScrollRef`——"这次滚动是我自己发起的"标志。它必须在原生 `onScroll` 处理函数
 *    **内部同步读取**，而 `onScroll` 触发的频率比 React 的 dispatch→render 周期更快；放进
 *    reducer state 就会重新引入"滚动锁与滚动同步互相打架"这个旧代码本来就是为了避免它才写成
 *    两个 ref 的 bug。
 *
 * 页面本身只负责摆图 + 把每一页的框交给 `BoxOverlay`，拖拽生命周期交给 `useDragBox`。
 * 对外只暴露一个命令式句柄 `showPage(pageNumber)`（React 19 的 ref-as-prop），供就绪提示条
 * "跳转修正"之类的跨组件动作使用。
 *
 * **props-in / callbacks-out**：本组件直接吃一个 `state: ReviewState` 与 `dispatch`，不建任何
 * Context（双 Context 拆分是 T18 的事）。之所以整份 state 而不是更细的切片：页面列的静态资产
 * 叠层要调用 T14 的选择器 `assetsForPage(state, pageNumber)`，而它的签名就是 `ReviewState`——
 * 传一个部分切片会迫使去改那个（本任务禁止改动的）选择器。
 */

import { useCallback, useEffect, useImperativeHandle, useRef, type Dispatch, type Ref } from "react";
import { ChevronLeft, ChevronRight } from "lucide-react";

import { assetsForPage, type ReviewAction, type ReviewState } from "./reviewMachine";
import { BoxOverlay, type EditableBox, type StaticAssetBox, type StaticQuestionBox } from "./BoxOverlay";
import { useDragBox } from "./useDragBox";

export interface PageStageHandle {
  /** 跳转到某一页：置当前页 + 平滑滚动 + 600ms 滚动锁（旧 `showPage` 的行为）。 */
  showPage: (pageNumber: number, behavior?: ScrollBehavior) => void;
}

export interface PageStageProps {
  state: ReviewState;
  dispatch: Dispatch<ReviewAction>;
  ref?: Ref<PageStageHandle>;
}

/** 程序化滚动解锁延迟——旧实现的 600ms，`behavior: "instant"` 时为 0（下一帧即解锁）。 */
const SCROLL_UNLOCK_MS = 600;

export function PageStage({ state, dispatch, ref }: PageStageProps) {
  const stageRef = useRef<HTMLDivElement>(null);
  const pageRefs = useRef(new Map<number, HTMLElement>());
  const scrollUnlockTimerRef = useRef<number | null>(null);
  const programmaticScrollRef = useRef(false);

  const { beginDrag, moveDrag, endDrag } = useDragBox({ dispatch, pageRefs });

  const orderedPages = state.pageOrder.flatMap((id) => {
    const page = state.pages[id];
    return page ? [page] : [];
  });

  const showPage = useCallback(
    (pageNumber: number, behavior: ScrollBehavior = "smooth") => {
      dispatch({ type: "SET_CURRENT_PAGE", pageNumber });
      programmaticScrollRef.current = true;
      // 同步清除上一个解锁计时器——连续快速翻页时唯一压得住的办法（见文件头 §3.3）。
      if (scrollUnlockTimerRef.current !== null) {
        window.clearTimeout(scrollUnlockTimerRef.current);
      }
      window.requestAnimationFrame(() => {
        const page = pageRefs.current.get(pageNumber);
        const stage = stageRef.current;
        const wrapper = page?.closest<HTMLElement>(".exam-page-wrap");
        if (stage && wrapper && typeof stage.scrollTo === "function") {
          stage.scrollTo({ top: Math.max(0, wrapper.offsetTop - 8), behavior });
        }
        scrollUnlockTimerRef.current = window.setTimeout(
          () => {
            programmaticScrollRef.current = false;
            scrollUnlockTimerRef.current = null;
          },
          behavior === "smooth" ? SCROLL_UNLOCK_MS : 0,
        );
      });
    },
    [dispatch],
  );

  useImperativeHandle(ref, () => ({ showPage }), [showPage]);

  // 卸载时清掉尚未到点的解锁计时器。旧实现没做——这里补上，避免组件消失后回调还去改 ref。
  useEffect(
    () => () => {
      if (scrollUnlockTimerRef.current !== null) {
        window.clearTimeout(scrollUnlockTimerRef.current);
      }
    },
    [],
  );

  const syncCurrentPageFromScroll = useCallback(() => {
    // 程序化跳页期间不做滚动同步——这正是这个 ref 存在的意义。
    if (programmaticScrollRef.current) return;
    const stage = stageRef.current;
    if (!stage) return;
    const top = stage.getBoundingClientRect().top + 24;
    let nearest = state.currentPage;
    let distance = Number.POSITIVE_INFINITY;
    for (const [pageNumber, element] of pageRefs.current) {
      const candidate = Math.abs(element.getBoundingClientRect().top - top);
      if (candidate < distance) {
        distance = candidate;
        nearest = pageNumber;
      }
    }
    if (nearest !== state.currentPage) {
      dispatch({ type: "SET_CURRENT_PAGE", pageNumber: nearest });
    }
  }, [state.currentPage, dispatch]);

  const selectQuestion = useCallback(
    (questionId: string, pageNumber: number) => {
      dispatch({ type: "SELECT_QUESTION", questionId, pageNumber });
      showPage(pageNumber);
    },
    [dispatch, showPage],
  );

  const selectAsset = useCallback(
    // `SELECT_ASSET` 已把 currentPage 设为资产所在页，无需再滚动（与旧实现一致）。
    (questionId: string, assetId: string, _pageNumber: number) => {
      dispatch({ type: "SELECT_ASSET", questionId, assetId });
    },
    [dispatch],
  );

  const pageNumbers = orderedPages.map((page) => page.pageNumber);
  const currentIndex = pageNumbers.indexOf(state.currentPage);
  const previousPage = currentIndex > 0 ? pageNumbers[currentIndex - 1] : undefined;
  const nextPage =
    currentIndex >= 0 && currentIndex < pageNumbers.length - 1
      ? pageNumbers[currentIndex + 1]
      : undefined;

  const switchToPage = (target: number | undefined) => {
    if (target === undefined) return;
    showPage(target);
    const firstQuestion = state.questionOrder
      .flatMap((id) => {
        const question = state.questions[id];
        return question ? [question] : [];
      })
      .find((question) => question.regions.some((region) => region.pageNumber === target));
    if (firstQuestion) {
      dispatch({ type: "SELECT_QUESTION", questionId: firstQuestion.id, pageNumber: target });
    } else {
      dispatch({ type: "SET_BOX_MODE", mode: "region" });
    }
  };

  // 资产 → 所属题目 的索引：`assetsForPage` 只需要页码就能把同页所有题目的资产列出来，而
  // 选中某个资产（`SELECT_ASSET`）需要它的 questionId，所以在这里补一层归属查询。
  const assetOwner = new Map<string, string>();
  for (const id of state.questionOrder) {
    const question = state.questions[id];
    if (!question) continue;
    for (const asset of question.assets) assetOwner.set(asset.id, question.id);
  }

  const selectedQuestion = state.selectedQuestionId
    ? state.questions[state.selectedQuestionId]
    : undefined;
  const selectedAsset =
    state.boxMode === "asset" && state.selectedAssetId && selectedQuestion
      ? (selectedQuestion.assets.find((asset) => asset.id === state.selectedAssetId) ?? null)
      : null;

  return (
    <section className="source-panel">
      <div
        ref={stageRef}
        className="page-stage page-stage-continuous"
        onScroll={syncCurrentPageFromScroll}
      >
        {orderedPages.map((page, pageIndex) => {
          const isCurrentPage = page.pageNumber === state.currentPage;

          const questionBoxes: StaticQuestionBox[] = [];
          for (const id of state.questionOrder) {
            const question = state.questions[id];
            if (!question) continue;
            const region = question.regions.find((item) => item.pageNumber === page.pageNumber);
            if (!region) continue;
            questionBoxes.push({
              questionId: question.id,
              number: question.number,
              bbox: region.bbox,
              regionCount: question.regions.length,
            });
          }

          // 正在编辑的框只画在当前页上（与旧实现一致：`isCurrentPage && …`）。
          let editable: EditableBox | null = null;
          if (isCurrentPage && selectedQuestion) {
            if (selectedAsset) {
              if (selectedAsset.page === page.pageNumber) {
                editable = {
                  kind: "asset",
                  questionId: selectedQuestion.id,
                  targetId: selectedAsset.id,
                  pageNumber: page.pageNumber,
                  bbox: selectedAsset.bbox,
                  role: selectedAsset.role,
                };
              }
            } else {
              const region = selectedQuestion.regions.find(
                (item) => item.pageNumber === page.pageNumber,
              );
              if (region) {
                editable = {
                  kind: "region",
                  questionId: selectedQuestion.id,
                  targetId: region.id,
                  pageNumber: page.pageNumber,
                  bbox: region.bbox,
                };
              }
            }
          }

          const assetBoxes: StaticAssetBox[] = [];
          assetsForPage(state, page.pageNumber).forEach((asset, index) => {
            if (editable?.kind === "asset" && editable.targetId === asset.id) return;
            const ownerId = assetOwner.get(asset.id);
            if (!ownerId) return;
            assetBoxes.push({
              assetId: asset.id,
              questionId: ownerId,
              role: asset.role,
              bbox: asset.bbox,
              index: index + 1,
            });
          });

          return (
            <div className="exam-page-wrap" key={page.id}>
              <span className="continuous-page-label">第 {page.pageNumber} 页</span>
              <div
                ref={(element) => {
                  if (element) pageRefs.current.set(page.pageNumber, element);
                  else pageRefs.current.delete(page.pageNumber);
                }}
                className={`exam-page${isCurrentPage ? " current" : ""}`}
                style={{ width: `${state.zoom}%` }}
                onClick={() => dispatch({ type: "SET_CURRENT_PAGE", pageNumber: page.pageNumber })}
                onPointerMove={moveDrag}
                onPointerUp={endDrag}
                onPointerCancel={endDrag}
              >
                <img
                  src={page.imageUrl}
                  alt={`原试卷第 ${page.pageNumber} 页`}
                  width={page.width}
                  height={page.height}
                  draggable={false}
                  loading={pageIndex === 0 ? "eager" : "lazy"}
                />
                <BoxOverlay
                  pageNumber={page.pageNumber}
                  questionBoxes={questionBoxes}
                  assetBoxes={assetBoxes}
                  editable={editable}
                  selectedQuestionId={state.selectedQuestionId}
                  onSelectQuestion={selectQuestion}
                  onSelectAsset={selectAsset}
                  onDragStart={beginDrag}
                />
              </div>
            </div>
          );
        })}
      </div>

      <div className="page-switch no-print">
        <button
          type="button"
          aria-label="上一页"
          disabled={previousPage === undefined}
          onClick={() => switchToPage(previousPage)}
        >
          <ChevronLeft size={15} />
        </button>
        <span>
          第 {state.currentPage} 页 / 共 {orderedPages.length} 页
        </span>
        <button
          type="button"
          aria-label="下一页"
          disabled={nextPage === undefined}
          onClick={() => switchToPage(nextPage)}
        >
          <ChevronRight size={15} />
        </button>
      </div>
    </section>
  );
}
