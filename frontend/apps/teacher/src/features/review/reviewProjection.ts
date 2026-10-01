/**
 * 审核台状态的**投影**——双 Context 拆分（docs/plan/10 §3.3）能真正省下渲染的那一半。
 *
 * ## 为什么不能直接把 `state` 塞进 data context
 *
 * reducer 的硬规则是「任何分支都返回全新对象 + 全新 Set 实例」（`withState`，见
 * `reviewMachine.ts`）。拖拽一帧就是一次 `PATCH_BOX`，于是：`state` 换身份、`dirtyQuestionIds`/
 * `adjustedQuestionIds` 换身份。只要 data context 的 value 里有 `state`，哪怕 `QuestionList`
 * 一个几何字段都不读，它每帧照样重渲染——双 Context 就白拆了。
 *
 * `projectReviewState(prev, next)` 因此做两件事：
 *
 * 1. **内容等价 → 返回 `prev` 本身**（连身份都不换），消费方一个字节的重渲染都没有。
 * 2. 真的变了 → 用 `next` 重建，但**按题各自决定**：这一题的数据字段没变、只有 bbox/页码变了，
 *    就把 `prev` 里那道题**原对象**放回去（列表里那道题的 `React.memo`/`key` 都不受影响）。
 *
 * 等价判定的两个细节，都是为拖拽服务的：
 *
 * - `dirtyQuestionIds`/`adjustedQuestionIds` **按内容比**（`sameIdSet`）。`withState` 每次
 *   dispatch 都铸新 Set，按身份比等于「每帧都变」。
 * - `regions`/`answerRegions`/`assets` 逐项比，但**跳过 `bbox`**；题目级的 `page`/`bbox` 也跳过。这些字段正是
 *   `PATCH_BOX`/`PATCH_ANSWER_BOX`（10e）唯一会改的东西。`region.id`/`pageNumber`/`position`、`asset.role`/`optionKey`/
 *   `page`/`url` 仍然参与比较——它们变了（删框、切角色）列表/画廊必须跟着变。
 *
 * `drag` 是唯一**真正逐帧**变、又不该参与比较的字段（没有任何面板读它）。
 * `COMPARED_FIELDS` 用 `satisfies Record<Exclude<keyof ReviewState, "drag" | "questions">, true>`
 * 声明：以后给 `ReviewState` 加字段却忘了想清楚它算不算「数据」，**编译期就报错**，不会悄悄地
 * 让某个新字段每帧重渲染整个列表。
 *
 * `currentPage`/`zoom`/`selectedQuestionId`/`boxMode`/`selectedAssetId` 仍然参与比较：它们是
 * 「视图状态」，但都不是逐帧变化的（用户滚动/缩放/点选才变），而 `QuestionList` 要读
 * `selectedQuestionId` 画 `.active`、`AssetGallery` 要读 `selectedAssetId`。把它们排除掉的唯一
 * 收益是省几次点击级渲染，代价是两个面板看不到选中态——不划算，所以留在这里。真正的逐帧字段
 * 只有 `drag` 与几何，那两个已经排除了。
 */

import type {
  ReviewAnswerRegion,
  ReviewAsset,
  ReviewQuestion,
  ReviewRegion,
  ReviewState,
} from "./reviewMachine";

/** 参与等价比较的字段——`drag`（逐帧）与 `questions`（逐题比）单独处理。 */
const COMPARED_FIELDS = {
  document: true,
  sections: true,
  sectionOrder: true,
  questionOrder: true,
  pages: true,
  pageOrder: true,
  sectionGaps: true,
  diagnostics: true,
  materials: true,
  materialOrder: true,
  looseImages: true,
  looseImageOrder: true,
  reviewReady: true,
  integrityFailure: true,
  stats: true,
  tagCatalog: true,
  listFilter: true,
  selectedQuestionId: true,
  selectedMaterialId: true,
  selectedLooseImageId: true,
  currentPage: true,
  zoom: true,
  boxMode: true,
  selectedAssetId: true,
  dirtyQuestionIds: true,
  adjustedQuestionIds: true,
  saveState: true,
  bulk: true,
  adoptNotice: true,
  documentMetaDraft: true,
  documentMetaMessage: true,
  answerImport: true,
  reextract: true,
  lastApiError: true,
} satisfies Record<Exclude<keyof ReviewState, "drag" | "questions">, true>;

type ComparableField = keyof typeof COMPARED_FIELDS;

/** 两个 id 集合内容是否相同（`withState` 每次都铸新 Set，只能按内容比）。 */
function sameIdSet(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
  if (a === b) return true;
  if (a.size !== b.size) return false;
  for (const id of a) if (!b.has(id)) return false;
  return true;
}

/** 字段值等价：恒等，或两个内容相同的 id 集合。 */
function sameFieldValue(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (a instanceof Set && b instanceof Set) {
    return sameIdSet(a as ReadonlySet<string>, b as ReadonlySet<string>);
  }
  return false;
}

function sameComparableFields(a: ReviewState, b: ReviewState): boolean {
  for (const key of Object.keys(COMPARED_FIELDS) as ComparableField[]) {
    if (!sameFieldValue(a[key], b[key])) return false;
  }
  return true;
}

/**
 * 两个分节框是否只有 bbox 不同（`PATCH_BOX` 改的就是 bbox）。`source` 参与比较：第一次拖动自动框时它
 * 翻成 `manual`（一次性的数据变化，与第一帧标脏同一拍），之后逐帧都不再变。
 */
function sameRegionData(a: ReviewRegion, b: ReviewRegion): boolean {
  return (
    a === b ||
    (a.id === b.id &&
      a.pageId === b.pageId &&
      a.pageNumber === b.pageNumber &&
      a.position === b.position &&
      a.source === b.source)
  );
}

/**
 * 两块答案区是否只有 bbox 不同（10e：答案区可拖，`PATCH_ANSWER_BOX` 只改 bbox）。`source` 参与比较，理由同
 * `sameRegionData`：第一次拖动时翻成 manual，是与第一帧标脏同一拍的一次性数据变化。
 */
function sameAnswerRegionData(a: ReviewAnswerRegion, b: ReviewAnswerRegion): boolean {
  return a === b || (a.id === b.id && a.pageNumber === b.pageNumber && a.source === b.source);
}

/** 两张资产是否只有 bbox 不同（拖拽改 bbox；切角色/绑定字母/换页/换 url 都要算数据变化）。 */
function sameAssetData(a: ReviewAsset, b: ReviewAsset): boolean {
  return (
    a === b ||
    (a.id === b.id &&
      a.role === b.role &&
      a.optionKey === b.optionKey &&
      a.kind === b.kind &&
      a.source === b.source &&
      a.label === b.label &&
      a.pageId === b.pageId &&
      a.page === b.page &&
      a.url === b.url &&
      a.nativeWidth === b.nativeWidth &&
      a.nativeHeight === b.nativeHeight &&
      a.position === b.position &&
      a.cropKey === b.cropKey &&
      a.createdAt === b.createdAt)
  );
}

/**
 * 一道题的数据是否未变（忽略 `page`/`bbox`/分段与资产的 `bbox`）。
 *
 * `options`/`tags`/`fieldDiffs`（以及 10f 的 `sources`/`merge`/`mergeTarget`）按**身份**比：reducer 只在它们真的变了时才铸新数组
 * （`PATCH_QUESTION_FIELD` 改 stem 时这三个保持原数组），所以身份比较既快又准。
 */
function sameQuestionData(a: ReviewQuestion, b: ReviewQuestion): boolean {
  if (a === b) return true;
  if (
    a.id !== b.id ||
    a.sectionId !== b.sectionId ||
    a.number !== b.number ||
    a.type !== b.type ||
    a.stem !== b.stem ||
    a.options !== b.options ||
    a.answer !== b.answer ||
    a.answerSource !== b.answerSource ||
    a.answerStatus !== b.answerStatus ||
    a.analysis !== b.analysis ||
    a.score !== b.score ||
    a.tags !== b.tags ||
    a.aiTagNames !== b.aiTagNames ||
    a.tagSuggestions !== b.tagSuggestions ||
    a.materialId !== b.materialId ||
    a.materialOrder !== b.materialOrder ||
    a.status !== b.status ||
    a.needsHumanReview !== b.needsHumanReview ||
    a.confidence !== b.confidence ||
    a.consistency !== b.consistency ||
    a.fieldDiffs !== b.fieldDiffs ||
    // 10f 合并状态：同样按身份比（只在 hydrate / MERGE / 合并回执时换新对象，拖拽帧里原样带过去）。
    a.sources !== b.sources ||
    a.merge !== b.merge ||
    a.mergeTarget !== b.mergeTarget ||
    a.mergeOptOut !== b.mergeOptOut ||
    a.regions.length !== b.regions.length ||
    a.answerRegions.length !== b.answerRegions.length ||
    a.assets.length !== b.assets.length
  ) {
    return false;
  }
  for (let index = 0; index < a.regions.length; index += 1) {
    const left = a.regions[index];
    const right = b.regions[index];
    if (!left || !right || !sameRegionData(left, right)) return false;
  }
  // 10e 起答案区可拖：拖一帧它的数组就换一次身份，所以逐项比、跳过 bbox（同题框）。
  for (let index = 0; index < a.answerRegions.length; index += 1) {
    const left = a.answerRegions[index];
    const right = b.answerRegions[index];
    if (!left || !right || !sameAnswerRegionData(left, right)) return false;
  }
  for (let index = 0; index < a.assets.length; index += 1) {
    const left = a.assets[index];
    const right = b.assets[index];
    if (!left || !right || !sameAssetData(left, right)) return false;
  }
  return true;
}

/**
 * 逐题投影：数据没变的题**复用 `prev` 里的原对象**；全部复用且键集合相同 → 复用整张 map。
 *
 * 复用整张 map 是关键：`questions` 的身份不变，`projectReviewState` 才能判定「这次没有数据变化」
 * 并返回 `prev` 本身，拖拽那一帧的 data context 因此连新对象都不产生。
 */
function projectQuestions(
  prev: Record<string, ReviewQuestion>,
  next: Record<string, ReviewQuestion>,
): Record<string, ReviewQuestion> {
  if (prev === next) return prev;
  let changed = false;
  const projected: Record<string, ReviewQuestion> = {};
  let count = 0;
  for (const id of Object.keys(next)) {
    const incoming = next[id];
    if (!incoming) continue;
    const existing = prev[id];
    if (existing && sameQuestionData(existing, incoming)) {
      projected[id] = existing;
    } else {
      projected[id] = incoming;
      changed = true;
    }
    count += 1;
  }
  // 服务端这次没返回的题目（被删/被过滤）也算变化。
  if (count !== Object.keys(prev).length) changed = true;
  return changed ? projected : prev;
}

/**
 * 把「每帧都变」的几何差异从 data context 的 state 里抹掉。
 *
 * - 数据未变 → 返回 `prev`（身份不变，零重渲染）。
 * - 数据变了 → 基于 `next` 重建，但 `questions` 用逐题投影、两个脏集合在内容相同时复用 `prev`
 *   的实例。
 */
export function projectReviewState(prev: ReviewState, next: ReviewState): ReviewState {
  if (prev === next) return prev;
  const questions = projectQuestions(prev.questions, next.questions);
  if (questions === prev.questions && sameComparableFields(prev, next)) return prev;

  const dirtyQuestionIds = sameIdSet(prev.dirtyQuestionIds, next.dirtyQuestionIds)
    ? prev.dirtyQuestionIds
    : next.dirtyQuestionIds;
  const adjustedQuestionIds = sameIdSet(prev.adjustedQuestionIds, next.adjustedQuestionIds)
    ? prev.adjustedQuestionIds
    : next.adjustedQuestionIds;

  return { ...next, questions, dirtyQuestionIds, adjustedQuestionIds };
}
