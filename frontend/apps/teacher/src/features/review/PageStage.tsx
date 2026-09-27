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
 * 对外暴露命令式句柄（React 19 的 ref-as-prop），供列表点题、键盘切题、就绪提示条"跳转修正"、
 * 漏题检查条这些跨组件动作使用：
 *
 * - `showPage(pageNumber)`——跳到某页页首（旧行为）。
 * - `revealQuestion(questionId)`——10d §二.2：滚到这道题**首段** region，框顶落在舞台视口 20% 处
 *   （数学见 `stageScroll.ts`，与缩放无关），并在那个框上播 1.2 秒高亮脉冲；没有 region 的题退回
 *   `showPage(题所在页)`。
 * - `revealPoint(pageNumber, y)`——漏题检查里没有 questionId 的诊断：把第 `y`% 行放到 20% 处，并画
 *   一条 1.2 秒的横线标记；`y` 为 null 时退回 `showPage`。
 *
 * 三者共用同一把 600ms 程序化滚动锁（`scrollStageTo`），连续快速切题时同步清掉上一次的解锁计时器。
 *
 * **10d §二.1 全题框线**：每页画出**所有**题在该页的 region（状态色 / 虚线 / 题号标签由
 * `questionBoxStatus`、`questionBoxLabels` 算）和只读答案区细线。点击**非选中**框只选中该题——
 * **不再滚动舞台**（框就在教师眼前，滚到页首反而把它挪走了）；左侧列表的"滚到可见"由
 * `QuestionList` 跟着选中项自己做。
 *
 * **10e §四**：每页再画待绑定图片（`pending` 橙色虚线 / `ignored` 灰色点线，点框打开绑定面板）、材料的图、
 * 题框 → 答案区连线（`connectorsByPage` 一次算好逐页分发，「显示连线」关掉时不画）；选中题在当前页的答案区是
 * 可拖的编辑框（`useDragBox` 同一条链路，目标 `kind: "answer"`），拖动时连线跟着视图侧的 state 逐帧走。
 * `revealLooseImage` 与 `revealQuestion` 同一套定位数学与高亮，给漏题检查条 / 就绪提示条的「待绑定图片」用。
 *
 * **10e §八.2**：已绑定的图再画一组右侧的题图 → 题目连线（`imageConnectorsByPage`，同一个「显示连线」开关）；从待绑定图片
 * 绑过来的题图 / 材料的图点了打开它的绑定面板（`looseImagesByAssetId` 给框标上 `looseImageId`）。`revealLooseImage` 与它的
 * 高亮都跟着图的**当前**框（`looseImageCurrentBox`：题图被拖过就是拖过之后的框）。
 *
 * **props-in / callbacks-out**：本组件直接吃一个 `state: ReviewState` 与 `dispatch`，不建任何
 * Context（双 Context 拆分是 T18 的事）。之所以整份 state 而不是更细的切片：页面列的静态资产
 * 叠层要调用 T14 的选择器 `assetsForPage(state, pageNumber)`，而它的签名就是 `ReviewState`——
 * 传一个部分切片会迫使去改那个（本任务禁止改动的）选择器。
 */

import {
  useCallback,
  useEffect,
  useImperativeHandle,
  useRef,
  useState,
  type Dispatch,
  type Ref,
} from "react";
import { ChevronLeft, ChevronRight } from "lucide-react";

import { connectorsByPage } from "./answerConnectors";
import { imageConnectorsByPage } from "./imageConnectors";
import {
  assetsForPage,
  looseImageCurrentBox,
  looseImagesByAssetId,
  questionBoxLabels,
  questionBoxStatus,
  type ReviewAction,
  type ReviewQuestion,
  type ReviewState,
} from "./reviewMachine";
import {
  BoxOverlay,
  type EditableAnswerBox,
  type EditableBox,
  type RevealHighlight,
  type StaticAnswerBox,
  type StaticAssetBox,
  type StaticLooseImageBox,
  type StaticMaterialAssetBox,
  type StaticMaterialBox,
  type StaticQuestionBox,
} from "./BoxOverlay";
import { REVEAL_PULSE_MS, revealScrollTop } from "./stageScroll";
import { useDragBox } from "./useDragBox";

export interface PageStageHandle {
  /** 跳转到某一页：置当前页 + 平滑滚动 + 600ms 滚动锁（旧 `showPage` 的行为）。 */
  showPage: (pageNumber: number, behavior?: ScrollBehavior) => void;
  /**
   * 定位到一道题的首段框：框顶落在视口 20% 处 + 1.2 秒高亮脉冲（10d §二.2）。
   * 没有 region 的题退回 `showPage(题所在页)`。**不改选中项**——选中由调用方派发。
   */
  revealQuestion: (questionId: string, behavior?: ScrollBehavior) => void;
  /** 定位到某页的第 `y`% 行（`null` → 页首）并画 1.2 秒横线标记（漏题检查条用）。 */
  revealPoint: (pageNumber: number, y: number | null, behavior?: ScrollBehavior) => void;
  /**
   * 定位到一则共用材料的首段框（10d §三），与 `revealQuestion` 同一套数学与高亮；没有框的材料退回
   * `showPage(material.pageNumber)`。**不改选中项**。
   */
  revealMaterial: (materialId: string, behavior?: ScrollBehavior) => void;
  /** 定位到一张待绑定图片（10e）：框顶落在视口 20% 处 + 高亮脉冲。**不打开面板**——那由调用方派发。 */
  revealLooseImage: (looseImageId: string, behavior?: ScrollBehavior) => void;
}

export interface PageStageProps {
  state: ReviewState;
  dispatch: Dispatch<ReviewAction>;
  /** 「显示连线」（视图菜单，只记在本机，默认开）。 */
  showConnectors?: boolean;
  ref?: Ref<PageStageHandle>;
}

/** 程序化滚动解锁延迟——旧实现的 600ms，`behavior: "instant"` 时为 0（下一帧即解锁）。 */
const SCROLL_UNLOCK_MS = 600;

/** 正在播放的定位高亮：题框脉冲（跟着该题该页 region 的**当前** bbox 画）或某页某高度的横线。 */
type RevealFlash =
  | { kind: "box"; questionId: string; pageNumber: number; token: number }
  | { kind: "material"; materialId: string; pageNumber: number; token: number }
  | { kind: "loose"; looseImageId: string; pageNumber: number; token: number }
  | { kind: "point"; pageNumber: number; y: number; token: number };

type RevealFlashInput =
  | { kind: "box"; questionId: string; pageNumber: number }
  | { kind: "material"; materialId: string; pageNumber: number }
  | { kind: "loose"; looseImageId: string; pageNumber: number }
  | { kind: "point"; pageNumber: number; y: number };

export function PageStage({ state, dispatch, showConnectors = true, ref }: PageStageProps) {
  const stageRef = useRef<HTMLDivElement>(null);
  const pageRefs = useRef(new Map<number, HTMLElement>());
  const scrollUnlockTimerRef = useRef<number | null>(null);
  const programmaticScrollRef = useRef(false);
  /**
   * 最新一次渲染拿到的 state 的镜像。命令式句柄（`revealQuestion`）在用户事件里被调用，要读到当前的
   * regions，又不能把 `state` 放进 `useCallback` 依赖（那样句柄每帧都换身份）。render 期赋值，理由同
   * `ReviewPage` 的 `stateRef`。
   */
  const stateRef = useRef(state);
  stateRef.current = state;

  const [flash, setFlash] = useState<RevealFlash | null>(null);
  const flashTimerRef = useRef<number | null>(null);
  const flashTokenRef = useRef(0);

  const { beginDrag, moveDrag, endDrag } = useDragBox({ dispatch, pageRefs });

  const orderedPages = state.pageOrder.flatMap((id) => {
    const page = state.pages[id];
    return page ? [page] : [];
  });

  /**
   * 程序化滚动的唯一出口：上锁 → 下一帧量 DOM、滚动 → 600ms 后解锁。`resolveTop` 放进 rAF 里调，
   * 量的是这一帧提交之后的布局。返回 `null` 表示量不到（页还没挂上），这一次就不滚，锁照常按时解开。
   */
  const scrollStageTo = useCallback(
    (resolveTop: (stage: HTMLElement) => number | null, behavior: ScrollBehavior) => {
      programmaticScrollRef.current = true;
      // 同步清除上一个解锁计时器——连续快速翻页时唯一压得住的办法（见文件头 §3.3）。
      if (scrollUnlockTimerRef.current !== null) {
        window.clearTimeout(scrollUnlockTimerRef.current);
      }
      window.requestAnimationFrame(() => {
        const stage = stageRef.current;
        const top = stage ? resolveTop(stage) : null;
        if (stage && top !== null && typeof stage.scrollTo === "function") {
          stage.scrollTo({ top, behavior });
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
    [],
  );

  const showPage = useCallback(
    (pageNumber: number, behavior: ScrollBehavior = "smooth") => {
      dispatch({ type: "SET_CURRENT_PAGE", pageNumber });
      scrollStageTo(() => {
        const wrapper = pageRefs.current.get(pageNumber)?.closest<HTMLElement>(".exam-page-wrap");
        return wrapper ? Math.max(0, wrapper.offsetTop - 8) : null;
      }, behavior);
    },
    [dispatch, scrollStageTo],
  );

  /** 某页第 `yPercent`% 行 → 让它落在视口 20% 处的 scrollTop（量不到页时 `null`）。 */
  const measureRevealTop = useCallback(
    (stage: HTMLElement, pageNumber: number, yPercent: number): number | null => {
      const page = pageRefs.current.get(pageNumber);
      const wrapper = page?.closest<HTMLElement>(".exam-page-wrap");
      if (!page || !wrapper) return null;
      return revealScrollTop({
        wrapperOffsetTop: wrapper.offsetTop,
        pageOffsetTop: page.offsetTop,
        pageHeight: page.offsetHeight,
        yPercent,
        viewportHeight: stage.clientHeight,
      });
    },
    [],
  );

  /** 播一次定位高亮：每次一个新 token（换 key 重播动画），1.2 秒后收起；新的一次覆盖旧的。 */
  const playFlash = useCallback((next: RevealFlashInput) => {
    flashTokenRef.current += 1;
    setFlash({ ...next, token: flashTokenRef.current });
    if (flashTimerRef.current !== null) window.clearTimeout(flashTimerRef.current);
    flashTimerRef.current = window.setTimeout(() => {
      flashTimerRef.current = null;
      setFlash(null);
    }, REVEAL_PULSE_MS);
  }, []);

  const revealQuestion = useCallback(
    (questionId: string, behavior: ScrollBehavior = "smooth") => {
      const question = stateRef.current.questions[questionId];
      if (!question) return;
      // regions 已按 (pageNumber, position) 排好——[0] 就是首段；跨页题定位到首段（10d 验收）。
      const region = question.regions[0];
      if (!region) {
        showPage(question.page, behavior);
        return;
      }
      dispatch({ type: "SET_CURRENT_PAGE", pageNumber: region.pageNumber });
      scrollStageTo((stage) => measureRevealTop(stage, region.pageNumber, region.bbox.y), behavior);
      playFlash({ kind: "box", questionId, pageNumber: region.pageNumber });
    },
    [dispatch, measureRevealTop, playFlash, scrollStageTo, showPage],
  );

  const revealPoint = useCallback(
    (pageNumber: number, y: number | null, behavior: ScrollBehavior = "smooth") => {
      if (y === null) {
        showPage(pageNumber, behavior);
        return;
      }
      dispatch({ type: "SET_CURRENT_PAGE", pageNumber });
      scrollStageTo((stage) => measureRevealTop(stage, pageNumber, y), behavior);
      playFlash({ kind: "point", pageNumber, y });
    },
    [dispatch, measureRevealTop, playFlash, scrollStageTo, showPage],
  );

  const revealMaterial = useCallback(
    (materialId: string, behavior: ScrollBehavior = "smooth") => {
      const material = stateRef.current.materials[materialId];
      if (!material) return;
      const region = material.regions[0];
      if (!region) {
        showPage(material.pageNumber, behavior);
        return;
      }
      dispatch({ type: "SET_CURRENT_PAGE", pageNumber: region.pageNumber });
      scrollStageTo((stage) => measureRevealTop(stage, region.pageNumber, region.bbox.y), behavior);
      playFlash({ kind: "material", materialId, pageNumber: region.pageNumber });
    },
    [dispatch, measureRevealTop, playFlash, scrollStageTo, showPage],
  );

  const revealLooseImage = useCallback(
    (looseImageId: string, behavior: ScrollBehavior = "smooth") => {
      const image = stateRef.current.looseImages[looseImageId];
      if (!image) return;
      // 已绑定的图定位到它**现在**的框（题图被拖过就是拖过之后的那一块）。
      const { pageNumber, bbox } = looseImageCurrentBox(stateRef.current, image);
      dispatch({ type: "SET_CURRENT_PAGE", pageNumber });
      scrollStageTo((stage) => measureRevealTop(stage, pageNumber, bbox.y), behavior);
      playFlash({ kind: "loose", looseImageId, pageNumber });
    },
    [dispatch, measureRevealTop, playFlash, scrollStageTo],
  );

  useImperativeHandle(
    ref,
    () => ({ showPage, revealQuestion, revealPoint, revealMaterial, revealLooseImage }),
    [showPage, revealQuestion, revealPoint, revealMaterial, revealLooseImage],
  );

  // 卸载时清掉尚未到点的计时器（滚动解锁 / 高亮收起），避免组件消失后回调还去改 ref / setState。
  useEffect(
    () => () => {
      if (scrollUnlockTimerRef.current !== null) {
        window.clearTimeout(scrollUnlockTimerRef.current);
      }
      if (flashTimerRef.current !== null) {
        window.clearTimeout(flashTimerRef.current);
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

  // 点页面上的框：只选中（当前页＝点中的那一页，可编辑框随之落到这一段上），**不滚动**——框就在
  // 教师眼前。列表那一侧的「滚到可见」由 `QuestionList` 跟着选中项自己做（10d §二.2 的反向同步）。
  const selectQuestion = useCallback(
    (questionId: string, pageNumber: number) => {
      dispatch({ type: "SELECT_QUESTION", questionId, pageNumber });
    },
    [dispatch],
  );

  // 点页面上的材料蓝框：只选中这则材料（右栏换成材料面板），同样不滚动；当前页＝点中的那一页。
  const selectMaterial = useCallback(
    (materialId: string, pageNumber: number) => {
      dispatch({ type: "SELECT_MATERIAL", materialId });
      dispatch({ type: "SET_CURRENT_PAGE", pageNumber });
    },
    [dispatch],
  );

  const selectAsset = useCallback(
    // `SELECT_ASSET` 已把 currentPage 设为资产所在页，无需再滚动（与旧实现一致）。
    (questionId: string, assetId: string, _pageNumber: number) => {
      dispatch({ type: "SELECT_ASSET", questionId, assetId });
    },
    [dispatch],
  );

  // 点页面上的待绑定图片：打开它的绑定面板（`SELECT_LOOSE_IMAGE` 已把当前页设到图所在页），不滚动。
  const selectLooseImage = useCallback(
    (looseImageId: string, _pageNumber: number) => {
      dispatch({ type: "SELECT_LOOSE_IMAGE", looseImageId });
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

  // 题号标签（跨节同号带节简称）一次算好，逐页查表。每帧重算也只是一遍 O(题数) 的扫描。
  const boxLabels = questionBoxLabels(state);

  // 选中的是共用材料 / 打开了待绑定图片的绑定面板时，题目那一侧没有「当前编辑对象」：不画可拖动的题框，题框也
  // 不加粗——右栏显示的是材料面板 / 绑定面板，拖一个看不见编辑器的题框只会让人困惑。
  const selectedQuestion =
    state.selectedQuestionId && !state.selectedMaterialId && !state.selectedLooseImageId
      ? state.questions[state.selectedQuestionId]
      : undefined;
  const selectedAsset =
    state.boxMode === "asset" && state.selectedAssetId && selectedQuestion
      ? (selectedQuestion.assets.find((asset) => asset.id === state.selectedAssetId) ?? null)
      : null;
  const answerSelected = state.boxMode === "answer" && selectedQuestion !== undefined;

  // 题框 → 答案区连线（决策 36）：一次算好、逐页分发。跟着视图侧的 state 算，拖动题框 / 答案区时逐帧跟随。
  const orderedQuestions = state.questionOrder.flatMap((id): ReviewQuestion[] => {
    const question = state.questions[id];
    return question ? [question] : [];
  });
  const connectors = showConnectors ? connectorsByPage(orderedQuestions) : null;
  // 题图 → 题目连线（决策 38）：同一个开关，同样跟着视图侧的 state（拖动题图时逐帧跟随）。
  const imageConnectors = showConnectors ? imageConnectorsByPage(state) : null;
  // 从待绑定图片绑过来的图：点它回到绑定面板（改绑 / 解除绑定）。
  const looseByAsset = looseImagesByAssetId(state);
  // 答案区标签「第 N 题 · 答案区」；跨节同号时前面加节简称（与题框标签同源）。
  const answerLabel = (question: ReviewQuestion) => {
    const tag = boxLabels[question.id]?.sectionTag;
    return `${tag ? `${tag} ` : ""}第 ${question.number.trim()} 题 · 答案区`;
  };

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
          const answerBoxes: StaticAnswerBox[] = [];
          let editableAnswer: EditableAnswerBox | null = null;
          for (const question of orderedQuestions) {
            for (const answer of question.answerRegions) {
              if (answer.pageNumber !== page.pageNumber) continue;
              // 选中题在当前页的那块答案区是可拖的编辑框（与题框「只在当前页上画编辑框」同一规则），不再画静态的一份。
              if (isCurrentPage && question.id === selectedQuestion?.id) {
                editableAnswer = {
                  kind: "answer",
                  questionId: question.id,
                  targetId: answer.id,
                  pageNumber: page.pageNumber,
                  bbox: answer.bbox,
                  label: answerLabel(question),
                };
                continue;
              }
              answerBoxes.push({
                questionId: question.id,
                key: answer.id,
                bbox: answer.bbox,
                label: answerLabel(question),
                source: answer.source,
              });
            }
            const region = question.regions.find((item) => item.pageNumber === page.pageNumber);
            if (!region) continue;
            questionBoxes.push({
              questionId: question.id,
              number: question.number,
              sectionTag: boxLabels[question.id]?.sectionTag ?? null,
              sectionLabel: state.sections[question.sectionId]?.label,
              bbox: region.bbox,
              regionCount: question.regions.length,
              status: questionBoxStatus(question),
              source: region.source,
            });
          }

          const materialBoxes: StaticMaterialBox[] = [];
          const materialAssetBoxes: StaticMaterialAssetBox[] = [];
          for (const materialId of state.materialOrder) {
            const material = state.materials[materialId];
            if (!material) continue;
            material.regions.forEach((region, index) => {
              if (region.pageNumber !== page.pageNumber) return;
              materialBoxes.push({
                materialId: material.id,
                key: `${material.id}:${index}`,
                bbox: region.bbox,
                memberCount: material.questionIds.length,
              });
            });
            for (const asset of material.assets) {
              if (asset.pageNumber !== page.pageNumber) continue;
              materialAssetBoxes.push({
                assetId: asset.id,
                materialId: material.id,
                bbox: asset.bbox,
                looseImageId: looseByAsset.get(asset.id)?.id ?? null,
              });
            }
          }

          // 待绑定图片：`bound` 的已经是归属方的一张图，不再画成待绑定框。
          const looseImageBoxes: StaticLooseImageBox[] = [];
          for (const looseImageId of state.looseImageOrder) {
            const image = state.looseImages[looseImageId];
            if (!image || image.pageNumber !== page.pageNumber || image.status === "bound") continue;
            looseImageBoxes.push({ looseImageId: image.id, bbox: image.bbox, status: image.status });
          }

          let highlight: RevealHighlight | null = null;
          if (flash && flash.pageNumber === page.pageNumber) {
            if (flash.kind === "point") {
              highlight = { kind: "point", y: flash.y, token: flash.token };
            } else if (flash.kind === "loose") {
              const image = state.looseImages[flash.looseImageId];
              const box = image ? looseImageCurrentBox(state, image) : null;
              if (box && box.pageNumber === page.pageNumber) {
                highlight = { kind: "box", bbox: box.bbox, token: flash.token };
              }
            } else if (flash.kind === "material") {
              const flashRegion = state.materials[flash.materialId]?.regions.find(
                (item) => item.pageNumber === page.pageNumber,
              );
              if (flashRegion) highlight = { kind: "box", bbox: flashRegion.bbox, token: flash.token };
            } else {
              // 跟着该段 region 的**当前** bbox 画：脉冲期间教师若拖动了框，高亮也跟着走。
              const flashRegion = state.questions[flash.questionId]?.regions.find(
                (item) => item.pageNumber === page.pageNumber,
              );
              if (flashRegion) highlight = { kind: "box", bbox: flashRegion.bbox, token: flash.token };
            }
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
              looseImageId: looseByAsset.get(asset.id)?.id ?? null,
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
                  answerBoxes={answerBoxes}
                  editableAnswer={editableAnswer}
                  answerSelected={answerSelected}
                  connectors={connectors?.get(page.pageNumber) ?? []}
                  imageConnectors={imageConnectors?.get(page.pageNumber) ?? []}
                  materialBoxes={materialBoxes}
                  materialAssetBoxes={materialAssetBoxes}
                  selectedMaterialId={state.selectedMaterialId}
                  onSelectMaterial={selectMaterial}
                  looseImageBoxes={looseImageBoxes}
                  selectedLooseImageId={state.selectedLooseImageId}
                  onSelectLooseImage={selectLooseImage}
                  highlight={highlight}
                  editable={editable}
                  selectedQuestionId={selectedQuestion?.id ?? null}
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
