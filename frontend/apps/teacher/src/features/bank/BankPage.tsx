/**
 * 题库页容器（`/bank`，docs/rebuild/11 §1.2~§1.5、Task 12 brief + 控制者裁定 R-PAR2/R-PAR8/R-PAR10）。
 *
 * 这一层是旧 `components/QuestionBank.tsx`（45 个 `useState`）拆完之后**唯一**持有状态与写操作的地方：
 * 子组件（`FolderTree`/`SearchBar`/`QuestionGrid`/`SelectionBar`/`SelectionBasket`/`TeacherProfileDialog`）
 * 全是 props-in / callbacks-out，这里把它们接到 URL、查询与 mutation 上。
 *
 * - **检索状态在 URL 里**（`bankFilters.ts`）：`parseBankUrl(searchParams)` 是唯一的真相，
 *   `toBankFilters(state, 教学范围)` 直接成为 `qk.bankOverview(filters)` 的一部分——筛选一变就是另一个
 *   缓存条目，React Query 在旧查询失去观察者时 abort 它的 `signal`（`useBankOverview` 把 `signal`
 *   透传给 `fetch`，`http.ts` 不重试被取消的请求），这就是规格 §1.3 的「AbortController」。
 * - **搜索框**是本地 state → `useDebouncedValue(…, 220)` → `setSearchParams(…, { replace: true })`：
 *   输入过程不堆历史；其余筛选、目录、翻页都用 push，「后退」回到上一个筛选。地址栏被外部改了
 *   （后退/前进、清除筛选）时输入框跟着 URL 走；是我们自己防抖写进去的那一次则不回写输入框，
 *   免得吞掉防抖触发后、导航落定前多敲的字。
 * - **服务端权威计数**（规格 §1.4）：所有写操作都走 api-client 的 mutation，它们自己失效 `["bank"]`；
 *   这里**没有**任何对 `stats`/`questionCount`/分面的本地加减或乐观插入，数字只来自重新请求的总览。
 *   本地即时反馈只给纯 UI 状态：选择（按选入顺序、跨页/跨筛选保留）、展开、弹窗开关、提示条。
 * - 删除确认在 `SelectionBar`/`SelectionBasket` 里各自做过（共用 `buildDeleteConfirmMessage`），这里不再确认；
 *   写操作的错误一律经 `describeBankError` 按 `code` 翻译：批量移动/删除给 `SelectionBar` 的 `error`，
 *   教学画像给弹窗的 `error`，其余（文件夹、合并、选中整组）走页面级 `.bank-notice.error`。
 *   成功提示（已创建 / 已移动 / 已永久删除 / 画像已保存 / 变式已采用、已放弃）09c 起改成 `Toast`（§7.8）。
 * - 「生成变式」记下 `variation.source`（点击时那张卡片的快照），在它上面挂 `VariationDialog`（Task 16，按来源 id 换 key：
 *   每次打开都是新状态机、新幂等键）。关闭、采用成功、放弃成功都清掉它；批量删除成功且删掉的就是这道题时也清掉。
 *   来源题从当前这一页的数据里消失时，**只在对话框还没发出请求时**（`variation.active === false`，由对话框的
 *   `onActiveChange` 报上来）才清掉：生成要好几分钟，期间切回窗口 / 前进后退都会重新拉取，这张卡片可能只是被别处
 *   新入库的题挤到了下一页、或合并组换了主版本（R20 本来就容忍）——这时卸载对话框，POST 照样在服务端跑完计费、
 *   候选成了孤儿，重开又是新键、再计费一次；原题真的被删 / 改了，服务端在检查点 ②/③ 会拒绝。采用成功的提示走
 *   `Toast`，计数照旧只来自 `useAcceptVariationCandidates` 失效后重新请求的总览。
 * - 09c §7.1~§7.2：页头用 `@jianti/ui` 的 `PageHeader`（标题「题库」、概况数字 `CountUp`、右侧列表 / 平铺
 *   `SegmentedControl`）；版面两列（目录栏 · 吸顶筛选条 + 列表）；有选中时底部升起 `SelectionBar`，选题篮开关在这里。
 * - 09c §7.9~§7.10：「编辑」打开就地编辑面板（`edit/QuestionEditSheet`，URL 带 `edit={id}`、replace，刷新后恢复），来源链接
 *   另外打开原卷对照（`edit/SourceCompareSheet`，贴在编辑面板左边；开合记在本机 `jianti.bank.compareOpen`）。面板里有未保存的
 *   修改时，经 `guardedPatch` 的目录 / 筛选 / 翻页变化先问「放弃未保存的修改？」；浏览器前进后退不拦（执行口径 6）。
 */
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useSearchParams } from "react-router";
import { ChevronRight, Grid2X2, House, Library, List, RotateCw, X } from "lucide-react";

import {
  fetchApprovedQuestions,
  useBankOverview,
  useCreateQuestionFolder,
  useDeleteQuestionFolder,
  useDeleteQuestions,
  useMoveQuestions,
  useOptOutQuestionMerge,
  useSetQuestionMergeMain,
  useSetQuestionsVisibility,
  useUpdateQuestionFolder,
  useUpdateTeacherProfile,
  type BankOverview,
  type BankQuestion,
  type BankStats,
  type QuestionDetail,
  type QuestionFolder,
} from "@jianti/api-client";
import { moveOrderedItem, type QuestionType } from "@jianti/domain";
import {
  CountUp,
  EmptyState,
  PageHeader,
  SegmentedControl,
  SkeletonRows,
  readPref,
  useConfirm,
  useEducationScope,
  useToast,
  writePref,
} from "@jianti/ui";

import {
  SHARE_CONFIRM_TITLE,
  SelectionBar,
  UNSHARE_CONFIRM_TITLE,
  buildShareConfirmMessage,
  buildUnshareConfirmMessage,
  type BankView,
} from "./SelectionBar";
import { FolderTree } from "./FolderTree";
import { QuestionGrid } from "./QuestionGrid";
import { SearchBar, type BankAnswerStatusFilter } from "./SearchBar";
import { SelectionBasket } from "./SelectionBasket";
import { TeacherProfileDialog, type TeacherProfileDraft } from "./TeacherProfileDialog";
import { describeBankError, describeVisibilityError } from "./bankErrors";
import {
  UNFILED,
  UNSET,
  activeFilterCount as countActiveFilters,
  bankEmptyReason,
  parseBankUrl,
  patchBankUrl,
  toBankFilters,
  toSearchParams,
  type BankRange,
  type BankUrlState,
  type SmartDimension,
} from "./bankFilters";
import { DISCARD_CONFIRM, QuestionEditSheet } from "./edit/QuestionEditSheet";
import { SourceCompareSheet } from "./edit/SourceCompareSheet";
import { cardFromDetail, type EditCard } from "./edit/sourceRegions";
import { useDebouncedValue } from "./useDebouncedValue";
import { VariationDialog } from "./variations/VariationDialog";
import { VARIATION_DISCARDED_NOTICE, variationAcceptedNotice } from "./variations/variationNotices";

/** 检索防抖（规格 §1.3、全局约束）。 */
const SEARCH_DEBOUNCE_MS = 220;

/** 原卷对照上次开着没有（本机偏好，09c 全局约束）。 */
const COMPARE_KEY = "jianti.bank.compareOpen";
/** 保存后卡片轻闪的时长（与 bank.css 的 `bank-card-flash` 一致）。 */
const FLASH_MS = 1400;

const PROFILE_SAVED_NOTICE = "教学画像已保存，后续识题会自动使用对应地区与教材标签";

const SMART_LABELS: Readonly<Record<SmartDimension, { label: string; unset: string }>> = {
  region: { label: "按地区", unset: "未设置地区" },
  textbook: { label: "按教材", unset: "未设置教材" },
};

/** 面包屑根节点的文案随范围变（14 D4）。 */
const SCOPE_ROOT_LABELS: Readonly<Record<BankRange | "all", string>> = {
  all: "题库",
  mine: "我的题库",
  school: "校本库",
  public: "公共题库",
};

/** 页面级提示只剩错误（成功提示走 Toast）。 */
type PageNotice = { text: string } | null;

/** 当前文件夹到根的路径（含自己），给地址栏用；防环 + 最多 8 层（与文件夹深度上限一致）。 */
function folderTrail(folders: readonly QuestionFolder[], folderId: string): QuestionFolder[] {
  const byId = new Map(folders.map((folder) => [folder.id, folder]));
  const trail: QuestionFolder[] = [];
  const seen = new Set<string>();
  let current = byId.get(folderId);
  while (current && !seen.has(current.id) && trail.length < 8) {
    seen.add(current.id);
    trail.unshift(current);
    current = current.parentId ? byId.get(current.parentId) : undefined;
  }
  return trail;
}

const VIEW_OPTIONS = [
  { value: "list", label: <List size={15} aria-hidden="true" />, title: "列表" },
  { value: "tiles", label: <Grid2X2 size={14} aria-hidden="true" />, title: "平铺" },
] as const satisfies readonly { value: BankView; label: ReactNode; title: string }[];

function BankHeader({ stats, view, onViewChange }: { stats?: BankStats; view: BankView; onViewChange: (view: BankView) => void }) {
  return (
    <PageHeader
      className="bank-page-header"
      title="题库"
      icon={<Library size={20} strokeWidth={1.75} />}
      summary={
        stats ? (
          <span className="bank-summary" aria-label="题库概况">
            <span>
              <b>
                <CountUp value={stats.approved} />
              </b>{" "}
              道已入库
            </span>
            <i className="sep" aria-hidden="true" />
            <span>
              <CountUp value={stats.withAssets} /> 道含图
            </span>
            <i className="sep" aria-hidden="true" />
            <span>
              <CountUp value={stats.papers} /> 份试卷
            </span>
          </span>
        ) : null
      }
      actions={
        <SegmentedControl<BankView>
          id="bank-view"
          ariaLabel="题库视图"
          size="sm"
          value={view}
          onChange={onViewChange}
          options={VIEW_OPTIONS}
        />
      }
    />
  );
}

export function BankPage() {
  const [searchParams, setSearchParams] = useSearchParams();
  const toast = useToast();
  const confirm = useConfirm();
  const urlState = useMemo(() => parseBankUrl(searchParams), [searchParams]);
  const { subject, stage } = useEducationScope();
  const overview = useBankOverview(toBankFilters(urlState, { subject, stage }));
  // 新筛选的请求失败时 `keepPreviousData` 给不出数据（`data === undefined`）——退回上一次成功的总览，
  // 资源管理器（文件夹树、检索栏）不整个消失，错误条上给「重试」「回到全部题目」。
  // 回退结果**按教学范围隔离**：教学范围切换器在常驻的外壳侧栏里，切换不会重新挂载本页；拿另一个范围的文件夹/卡片/
  // 统计顶上会让教师以为那是当前范围的内容，按 id 的写操作还会悄悄改到另一个范围的数据。所以只在同一范围内回退
  // （换筛选/文件夹/翻页），范围对不上又没有数据就是整页错误态。只记真正属于当前 key 的结果——`keepPreviousData`
  // 在新 key 加载期间给的占位数据是**上一个** key 的，不能记到当前范围名下。
  const scopeKey = `${subject}|${stage}`; // 学段只会是 primary/middle/high，不含「|」
  const [lastGood, setLastGood] = useState<{ scopeKey: string; data: BankOverview } | null>(null);
  if (overview.data && !overview.isPlaceholderData && (lastGood?.data !== overview.data || lastGood?.scopeKey !== scopeKey)) {
    setLastGood({ scopeKey, data: overview.data });
  }
  const data = overview.data ?? (lastGood?.scopeKey === scopeKey ? lastGood.data : undefined);
  const items = useMemo(() => data?.items ?? [], [data]);

  // 最新的 URL 状态与 setter——异步回调（mutation 成功、防抖）里读它，而不是读闭包里可能过期的那份。
  const latest = useRef({ urlState, setSearchParams });
  useEffect(() => {
    latest.current = { urlState, setSearchParams };
  });

  /** 按当前 URL 打补丁（`patchBankUrl`：除 page/view/edit 外的变化把 page 重置为 1）。默认 push。 */
  const patchUrl = useCallback((patch: Partial<BankUrlState>, replace = false) => {
    const { urlState: current, setSearchParams: set } = latest.current;
    set(toSearchParams(patchBankUrl(current, patch)), { replace });
  }, []);

  // ---- 就地编辑面板 + 原卷对照（09c §7.9~§7.10） ------------------------------------------------
  const editId = urlState.edit ?? null;
  /** 最近一次打开的题：关闭后面板还要用它滑出去。 */
  const [shownEditId, setShownEditId] = useState<string | null>(editId);
  if (editId && editId !== shownEditId) setShownEditId(editId);
  const [compareOpen, setCompareOpen] = useState(() => readPref(COMPARE_KEY) === "1");
  const [compareSourceId, setCompareSourceId] = useState<string | null>(null);
  const [editWidth, setEditWidth] = useState(600);
  const [detailCard, setDetailCard] = useState<EditCard | null>(null);
  const [flashId, setFlashId] = useState<string | null>(null);
  const editDirty = useRef(false);

  useEffect(() => {
    if (!flashId) return;
    const timer = window.setTimeout(() => setFlashId(null), FLASH_MS);
    return () => window.clearTimeout(timer);
  }, [flashId]);

  function setCompare(open: boolean) {
    setCompareOpen(open);
    writePref(COMPARE_KEY, open ? "1" : "0");
  }

  /** 打开编辑面板：`withCompare` 不给时沿用上次的对照开合；`sourceQuestionId` 是对照哪一份来源（缺省主版本）。 */
  function openEditor(questionId: string, withCompare?: boolean, sourceQuestionId?: string) {
    if (withCompare !== undefined) setCompare(withCompare);
    setCompareSourceId(sourceQuestionId ?? null);
    patchUrl({ edit: questionId }, true);
  }

  function closeEditor() {
    editDirty.current = false;
    patchUrl({ edit: undefined }, true);
  }

  const reportEditDirty = useCallback((dirty: boolean) => {
    editDirty.current = dirty;
  }, []);

  const reportDetail = useCallback((detail: QuestionDetail) => {
    setDetailCard(cardFromDetail(detail));
  }, []);

  /**
   * 目录 / 筛选 / 翻页走这一层：编辑面板开着时这些变化会关掉它；有未保存的修改就先问（执行口径 6）。
   * 只改 `view` 不算离开。搜索框的防抖写 URL 不经这里（面板开着时搜索框在遮罩下面，打不了字）。
   */
  const guardedPatch = useCallback(
    async (patch: Partial<BankUrlState>, replace = false) => {
      const leavesEditor = Boolean(latest.current.urlState.edit) && !("edit" in patch) && Object.keys(patch).some((key) => key !== "view");
      if (leavesEditor && editDirty.current && !(await confirm(DISCARD_CONFIRM))) return;
      if (leavesEditor) editDirty.current = false;
      patchUrl(leavesEditor ? { ...patch, edit: undefined } : patch, replace);
    },
    [confirm, patchUrl],
  );

  // 当前页比总览刚返回的 `pageCount` 还大（翻到最后一页之后批量删除/移动清空了它，或后端不会
  // 主动钳制页码）时，把 URL 的 page 拉回最后一页（C-M1）。只看**这一次真正成功**的响应
  // （不是 `keepPreviousData` 占位、也不是失败后回退用的 `lastGood`）——那两种都可能是上一个
  // page 的旧数字，拿来钳这一次的 URL 会钳错。
  useEffect(() => {
    const pagination = overview.data?.pagination;
    if (!pagination || overview.isPlaceholderData) return;
    if (pagination.pageCount > 0 && pagination.page > pagination.pageCount) {
      patchUrl({ page: pagination.pageCount }, true);
    }
  }, [overview.data, overview.isPlaceholderData, patchUrl]);

  // ---- 搜索框：本地 state → 防抖 → URL（replace） -------------------------------------------
  const [queryInput, setQueryInput] = useState(urlState.q);
  const debouncedQuery = useDebouncedValue(queryInput, SEARCH_DEBOUNCE_MS);
  /** 防抖刚写进地址栏、还没被下面的同步认领的 q——认领一次就清掉。 */
  const [ownWriteQ, setOwnWriteQ] = useState<string | null>(null);
  const [syncedUrlQ, setSyncedUrlQ] = useState(urlState.q);
  if (urlState.q !== syncedUrlQ) {
    // URL 里的 q 变了：是我们自己防抖写的就认领掉、不动输入框（导航落定前可能又多敲了字）；
    // 否则是外部改的（后退/前进、清除筛选），输入框跟上 URL——输入框一变，防抖定时器也随之重来，
    // 不会再把旧输入写回去。不能拿「URL 等于防抖值」来判断：快速后退时防抖值可能还停在旧值上。
    setSyncedUrlQ(urlState.q);
    if (ownWriteQ !== null && urlState.q === ownWriteQ) setOwnWriteQ(null);
    else setQueryInput(urlState.q);
  }
  useEffect(() => {
    if (debouncedQuery === latest.current.urlState.q) return;
    setOwnWriteQ(debouncedQuery);
    patchUrl({ q: debouncedQuery }, true);
  }, [debouncedQuery, patchUrl]);

  // ---- 纯 UI 状态 -----------------------------------------------------------------------------
  const [selected, setSelected] = useState<BankQuestion[]>([]);
  const selectedIds = useMemo(() => new Set(selected.map((question) => question.id)), [selected]);
  const [expandedIds, setExpandedIds] = useState<ReadonlySet<string>>(() => new Set());
  const [notice, setNotice] = useState<PageNotice>(null);
  const [profileOpen, setProfileOpen] = useState(false);
  const [basketOpen, setBasketOpen] = useState(false);
  // 抽屉开关在页面：选择清空时一并关上（下次选题不会直接弹开抽屉）。
  if (selected.length === 0 && basketOpen) setBasketOpen(false);
  /**
   * 「生成变式」的原题（点击时的卡片快照）；非空时挂 `VariationDialog`。`active`：对话框已经发出过请求（阶段离开了
   * editing），这之后不再因为数据里暂时找不到这张卡片而卸载它。
   */
  const [variation, setVariation] = useState<{ source: BankQuestion; active: boolean } | null>(null);
  const variationSource = variation?.source ?? null;
  // 还没发出请求时，来源题从当前数据里消失（被删了，或别处的改动让它离开了这一页）→ 清掉来源，对话框随之卸载。
  if (variation && !variation.active && !items.some((item) => item.id === variation.source.id)) setVariation(null);
  const reportVariationActive = useCallback((active: boolean) => {
    setVariation((current) => (current && current.active !== active ? { ...current, active } : current));
  }, []);

  // ---- 写操作（都已在 api-client 里失效 ["bank"]，这里不碰任何计数） ---------------------------
  const createFolder = useCreateQuestionFolder();
  const updateFolder = useUpdateQuestionFolder();
  const deleteFolder = useDeleteQuestionFolder();
  const updateProfile = useUpdateTeacherProfile();
  const moveQuestions = useMoveQuestions();
  const deleteQuestions = useDeleteQuestions();
  const optOutMerge = useOptOutQuestionMerge();
  const setMergeMain = useSetQuestionMergeMain();
  // 共享 / 取消共享：批量（浮动操作条，错误显示在条上）与单题（卡片 / 编辑面板，错误走页面级提示）各一个实例，互不串错。
  const shareBatch = useSetQuestionsVisibility();
  const shareSingle = useSetQuestionsVisibility();

  const bulkPending = moveQuestions.isPending || deleteQuestions.isPending || shareBatch.isPending;
  const bulkErrorText = moveQuestions.error
    ? describeBankError(moveQuestions.error)
    : deleteQuestions.error
      ? describeBankError(deleteQuestions.error)
      : shareBatch.error
        ? describeVisibilityError(shareBatch.error)
        : null;
  /** 「我的」范围里每张卡片都是自己创建的：只有这里能确定校本卡片属于自己，才给「取消共享」。 */
  const ownedScope = urlState.scope === "mine";

  const activeFolderId = urlState.folderId || null;
  const activeSmart = urlState.smart?.value ? urlState.smart : null;
  /** 从当前位置新建：正浏览某个自建文件夹时建成它的子文件夹，否则建到根目录（同 `FolderTree`）。 */
  const currentFolderId = activeFolderId && activeFolderId !== UNFILED ? activeFolderId : null;

  function showError(error: unknown) {
    setNotice({ text: describeBankError(error) });
  }

  // 文件夹
  function handleCreateFolder(parentId: string | null, name: string) {
    setNotice(null);
    createFolder.mutate(
      { name, parentId },
      {
        onSuccess: (folder) => {
          patchUrl({ folderId: folder.id });
          toast({ text: `已创建“${folder.name}”` });
        },
        onError: showError,
      },
    );
  }

  function handleRenameFolder(folderId: string, name: string) {
    setNotice(null);
    updateFolder.mutate({ folderId, body: { name } }, { onError: showError });
  }

  function handleMoveFolder(folderId: string, parentId: string | null) {
    setNotice(null);
    updateFolder.mutate({ folderId, body: { parentId } }, { onError: showError });
  }

  function handleDeleteFolder(folderId: string) {
    setNotice(null);
    deleteFolder.mutate(folderId, {
      onSuccess: () => {
        if (latest.current.urlState.folderId === folderId) patchUrl({ folderId: undefined });
      },
      onError: showError,
    });
  }

  // 选择
  function toggleSelect(questionId: string) {
    const card = items.find((item) => item.id === questionId);
    setSelected((current) => {
      if (current.some((item) => item.id === questionId)) return current.filter((item) => item.id !== questionId);
      return card ? [...current, card] : current;
    });
  }

  function toggleSelectPage() {
    setSelected((current) => {
      const have = new Set(current.map((item) => item.id));
      const allSelected = items.length > 0 && items.every((item) => have.has(item.id));
      if (allSelected) {
        const onPage = new Set(items.map((item) => item.id));
        return current.filter((item) => !onPage.has(item.id));
      }
      return [...current, ...items.filter((item) => !have.has(item.id))];
    });
  }

  /**
   * 「选中整组」：材料的成员里不在本页（也没选过）的，用 `fetchApprovedQuestions(ids)` 取回，再按材料顺序追加。
   * 服务端会把组内非主版本换成主版本（R22）——换来的卡片 id 不在成员名单里，按服务端给的顺序接在后面。
   */
  async function selectGroup(memberQuestionIds: string[]) {
    setNotice(null);
    const known = new Map<string, BankQuestion>();
    for (const question of [...items, ...selected]) known.set(question.id, question);
    const missing = memberQuestionIds.filter((id) => !known.has(id));
    let fetched: BankQuestion[] = [];
    if (missing.length > 0) {
      try {
        fetched = await fetchApprovedQuestions(missing);
      } catch (error) {
        showError(error);
        return;
      }
    }
    for (const question of fetched) if (!known.has(question.id)) known.set(question.id, question);
    const members = new Set(memberQuestionIds);
    const ordered = [
      ...memberQuestionIds.flatMap((id) => {
        const question = known.get(id);
        return question ? [question] : [];
      }),
      ...fetched.filter((question) => !members.has(question.id)),
    ];
    setSelected((current) => {
      const have = new Set(current.map((item) => item.id));
      const additions = ordered.filter((question) => {
        if (have.has(question.id)) return false;
        have.add(question.id);
        return true;
      });
      return additions.length > 0 ? [...current, ...additions] : current;
    });
  }

  function toggleExpand(questionId: string) {
    setExpandedIds((current) => {
      const next = new Set(current);
      if (next.has(questionId)) next.delete(questionId);
      else next.add(questionId);
      return next;
    });
  }

  /** 「取消选择」：连同上一次批量操作的错误一起清掉（错误说的是那一批已选的题）。 */
  function clearSelection() {
    setSelected([]);
    moveQuestions.reset();
    deleteQuestions.reset();
    shareBatch.reset();
  }

  // 批量移动 / 删除（确认已在 SelectionBar / SelectionBasket 里做过）
  function dropFromSelection(ids: readonly string[]) {
    const done = new Set(ids);
    setSelected((current) => current.filter((item) => !done.has(item.id)));
  }

  function handleMoveQuestions(folderId: string | null) {
    if (selected.length === 0 || bulkPending) return;
    const ids = selected.map((question) => question.id);
    setNotice(null);
    deleteQuestions.reset();
    shareBatch.reset();
    moveQuestions.mutate(
      { ids, folderId },
      {
        onSuccess: (result) => {
          dropFromSelection(ids);
          toast({ text: `已移动 ${result.moved} 道题` });
        },
      },
    );
  }

  function handleDeleteQuestions() {
    if (selected.length === 0 || bulkPending) return;
    const ids = selected.map((question) => question.id);
    setNotice(null);
    moveQuestions.reset();
    shareBatch.reset();
    deleteQuestions.mutate(
      { ids },
      {
        onSuccess: (result) => {
          dropFromSelection(ids);
          // 删掉的就是变式来源：无论对话框在哪个阶段都清掉（原题已经不在了）。
          setVariation((current) => (current && ids.includes(current.source.id) ? null : current));
          toast({ text: `已永久删除 ${result.deleted} 道题` });
        },
      },
    );
  }

  // 共享到校本库 / 取消共享（14 D4）：确认在这里做（批量条与单题快捷操作同一份文案），成功后计数与徽标都以失效后重新请求的总览为准。
  async function requestVisibility(ids: string[], visibility: "school" | "private", batch: boolean) {
    if (ids.length === 0 || bulkPending || shareSingle.isPending) return;
    const share = visibility === "school";
    const confirmed = await confirm({
      title: share ? SHARE_CONFIRM_TITLE : UNSHARE_CONFIRM_TITLE,
      message: share ? buildShareConfirmMessage(ids.length) : buildUnshareConfirmMessage(ids.length),
      confirmLabel: share ? "共享" : "取消共享",
    });
    if (!confirmed) return;
    setNotice(null);
    moveQuestions.reset();
    deleteQuestions.reset();
    const mutation = batch ? shareBatch : shareSingle;
    mutation.mutate(
      { questionIds: ids, visibility },
      {
        onSuccess: (result) => {
          if (batch) dropFromSelection(ids);
          toast({ text: share ? `已共享 ${result.updated} 道题到校本库` : `已取消共享 ${result.updated} 道题` });
        },
        onError: batch ? undefined : (error) => setNotice({ text: describeVisibilityError(error) }),
      },
    );
  }

  function handleBatchVisibility(visibility: "school" | "private") {
    void requestVisibility(
      selected.map((question) => question.id),
      visibility,
      true,
    );
  }

  // 合并卡片（确认已在 QuestionCard 里做过）
  function handleOptOut(questionId: string) {
    setNotice(null);
    optOutMerge.mutate(questionId, { onError: showError });
  }

  function handleSetMain(questionId: string) {
    setNotice(null);
    setMergeMain.mutate(questionId, { onError: showError });
  }

  // 教学画像
  function openProfile() {
    updateProfile.reset();
    setProfileOpen(true);
  }

  function closeProfile() {
    setProfileOpen(false);
    updateProfile.reset();
  }

  function saveProfile(draft: TeacherProfileDraft) {
    setNotice(null);
    updateProfile.mutate(draft, {
      onSuccess: () => {
        setProfileOpen(false);
        toast({ text: PROFILE_SAVED_NOTICE });
      },
    });
  }

  // 检索栏
  /** 换范围回到第 1 页；公共 / 校本范围里没有「我的文件夹」的内容，顺手退出当前文件夹（否则一定是空的）。 */
  function changeScope(scope: BankRange | undefined) {
    void guardedPatch(scope === "public" || scope === "school" ? { scope, folderId: undefined } : { scope });
  }

  function clearFilters() {
    setQueryInput("");
    patchUrl({ q: "", type: undefined, tag: undefined, documentId: undefined, answerStatus: undefined, grade: undefined });
  }

  // 防抖期间输入框与 URL 的 q 可能不同——计数跟输入框走（原行为）。
  const activeFilterCount = countActiveFilters({ ...urlState, q: queryInput });

  /** 换文件夹 / 目录视为新的一页（卡片错峰进入）；筛选与翻页不算。 */
  const staggerKey = `${scopeKey}|${urlState.folderId ?? ""}|${urlState.smart?.value ?? ""}`;

  /** 检索失败的错误条：「重试」同一个筛选；地址栏带着参数时再给「回到全部题目」（回到不带参数的 `/bank`）。 */
  const queryErrorNotice = overview.isError ? (
    <div className="bank-notice error" role="alert">
      <span>{describeBankError(overview.error)}</span>
      <span className="bank-notice-actions">
        <button type="button" onClick={() => void overview.refetch()}>
          <RotateCw size={12} /> 重试
        </button>
        {searchParams.toString() !== "" ? (
          <button type="button" onClick={() => latest.current.setSearchParams(new URLSearchParams())}>
            <House size={12} /> 回到全部题目
          </button>
        ) : null}
      </span>
    </div>
  ) : null;

  // 挂载条件与 `key`/回调都只看 `variationSource`——与下面 `!data` 分支是否命中无关。一个教学范围
  // 切换请求失败（`data` 变回 `undefined`，见 D-M1）不该卸载一个正在生成/审阅/采用/放弃的对话框：
  // 两个 return 分支因此共用同一个节点，而不是只在下面「有数据」的分支里挂。
  const variationDialogNode = variationSource ? (
    <VariationDialog
      key={variationSource.id}
      question={variationSource}
      onActiveChange={reportVariationActive}
      onClose={() => setVariation(null)}
      onAccepted={(accepted, qualityMode) => {
        setVariation(null);
        toast({ text: variationAcceptedNotice(accepted, qualityMode) });
      }}
      onDiscarded={() => {
        setVariation(null);
        toast({ text: VARIATION_DISCARDED_NOTICE });
      }}
    />
  ) : null;

  const changeView = (view: BankView) => patchUrl({ view }, true);

  // 编辑面板与原卷对照：同样与 `!data` 分支无关（刷新带 `edit=` 时总览可能还在加载）。
  const editCard: EditCard | null = shownEditId ? (items.find((item) => item.id === shownEditId) ?? null) : null;
  // 用题目详情拼的卡片只在总览已经到了、而这道题确实不在当前页时才用（总览还在加载时先等它，卡片里的信息更全）。
  const compareCard = editCard ?? (data && detailCard && detailCard.id === shownEditId ? detailCard : null);
  const editorNodes = shownEditId ? (
    <>
      <QuestionEditSheet
        open={Boolean(editId)}
        questionId={editId ?? shownEditId}
        pageItems={items}
        card={editCard}
        compareOpen={compareOpen}
        onToggleCompare={() => setCompare(!compareOpen)}
        onNavigate={(questionId) => {
          setCompareSourceId(null);
          patchUrl({ edit: questionId }, true);
        }}
        onClose={closeEditor}
        onSaved={(questionId) => setFlashId(questionId)}
        onDirtyChange={reportEditDirty}
        onWidthChange={setEditWidth}
        onLoaded={reportDetail}
        onSetVisibility={(questionId, visibility) => void requestVisibility([questionId], visibility, false)}
        canUnshare={ownedScope}
        sharePending={shareSingle.isPending || shareBatch.isPending}
        subject={subject}
        stage={stage}
      />
      <SourceCompareSheet
        open={Boolean(editId) && compareOpen}
        onClose={() => setCompare(false)}
        card={compareCard}
        sourceQuestionId={compareSourceId}
        onSourceChange={setCompareSourceId}
        editWidth={editWidth}
      />
    </>
  ) : null;

  if (!data) {
    return (
      <div className="page-shell bank-page bank-explorer-page">
        <BankHeader view={urlState.view} onViewChange={changeView} />
        {queryErrorNotice ?? <SkeletonRows rows={6} variant="question" label="正在加载题库…" />}
        {variationDialogNode}
        {editorNodes}
      </div>
    );
  }

  const trail = currentFolderId ? folderTrail(data.folders, currentFolderId) : [];
  // 年级筛选不进地址栏（它是筛选，不是位置）。
  const crumbs = (
    <nav className="explorer-addressbar" aria-label="当前位置">
      <button type="button" onClick={() => void guardedPatch({ folderId: undefined })}>
        <House size={13} /> {SCOPE_ROOT_LABELS[urlState.scope ?? "all"]}
      </button>
      {trail.map((folder) => (
        <span key={folder.id}>
          <ChevronRight size={12} />
          <button type="button" onClick={() => void guardedPatch({ folderId: folder.id })}>
            {folder.name}
          </button>
        </span>
      ))}
      {activeFolderId === UNFILED ? (
        <span>
          <ChevronRight size={12} />
          <b>未分类</b>
        </span>
      ) : null}
      {activeSmart ? (
        <>
          <span>
            <ChevronRight size={12} />
            <b>{SMART_LABELS[activeSmart.dimension].label}</b>
          </span>
          <span>
            <ChevronRight size={12} />
            <b>{activeSmart.value === UNSET ? SMART_LABELS[activeSmart.dimension].unset : activeSmart.value}</b>
          </span>
        </>
      ) : null}
    </nav>
  );

  return (
    <div className="page-shell bank-page bank-explorer-page">
      <BankHeader stats={data.stats} view={urlState.view} onViewChange={changeView} />

      {queryErrorNotice}

      {notice ? (
        <div className="bank-notice error" role="alert">
          <span>{notice.text}</span>
          <button type="button" className="ui-icon-btn" aria-label="关闭提示" onClick={() => setNotice(null)}>
            <X size={13} />
          </button>
        </div>
      ) : null}

      <div className="bank-explorer">
        <FolderTree
          folders={data.folders}
          facets={data.facets}
          approvedTotal={data.stats.approved}
          activeFolderId={activeFolderId}
          activeSmart={activeSmart}
          profile={data.profile}
          onSelectFolder={(folderId) => void guardedPatch({ folderId: folderId ?? undefined })}
          onSelectSmart={(dimension, value) => void guardedPatch({ smart: { dimension, value } })}
          onCreate={handleCreateFolder}
          onRename={handleRenameFolder}
          onMove={handleMoveFolder}
          onDelete={handleDeleteFolder}
          onEditProfile={openProfile}
        />

        <main className="bank-explorer-main">
          <SearchBar
            className="explorer-toolbar"
            scope={urlState.scope}
            onScopeChange={changeScope}
            query={queryInput}
            onQueryChange={setQueryInput}
            type={urlState.type}
            onTypeChange={(type: QuestionType | undefined) => void guardedPatch({ type })}
            sourceId={urlState.documentId || undefined}
            sources={data.sources}
            onSourceChange={(documentId) => void guardedPatch({ documentId })}
            answerStatus={urlState.answerStatus}
            onAnswerStatusChange={(answerStatus: BankAnswerStatusFilter | undefined) => void guardedPatch({ answerStatus })}
            grade={urlState.grade}
            grades={data.facets.grades}
            onGradeChange={(grade) => void guardedPatch({ grade })}
            tags={data.tags}
            activeTag={urlState.tag || undefined}
            onTagChange={(tag) => void guardedPatch({ tag })}
            activeFilterCount={activeFilterCount}
            onClear={clearFilters}
          />

          <QuestionGrid
            className="explorer-content"
            items={items}
            view={urlState.view}
            selectedIds={selectedIds}
            expandedIds={expandedIds}
            onToggleSelect={toggleSelect}
            onToggleSelectPage={toggleSelectPage}
            onToggleExpand={toggleExpand}
            onGenerateVariation={(questionId) => {
              // 当前对话框已经发出过请求（生成中/审阅中/采用中/放弃中，包括待重放）时忽略——
              // 键盘用户可能绕过遮罩点到别的卡片，换掉 `variation` 会连带卸载正在计费的那一个（D-M2）。
              if (variation?.active) return;
              const source = items.find((item) => item.id === questionId);
              setVariation(source ? { source, active: false } : null);
            }}
            onSelectGroup={(memberQuestionIds) => void selectGroup(memberQuestionIds)}
            onSetMain={handleSetMain}
            onOptOut={handleOptOut}
            onEdit={(questionId) => openEditor(questionId)}
            onOpenSource={(questionId, sourceQuestionId) => openEditor(questionId, true, sourceQuestionId)}
            onShare={(questionId) => void requestVisibility([questionId], "school", false)}
            onUnshare={ownedScope ? (questionId) => void requestVisibility([questionId], "private", false) : undefined}
            sharePending={shareSingle.isPending || shareBatch.isPending}
            flashId={flashId}
            staggerKey={staggerKey}
            isFirstLoad={false}
            crumbs={crumbs}
            // 有可清除的筛选：「没有符合条件的题目」+「清除筛选」；否则交给 QuestionGrid 按 emptyReason 说话
            // （自建文件夹「这个文件夹还是空的」、未分类「没有未分类的题目」、没选文件夹 / 只有智能目录「没有符合条件的题目」）。
            emptyState={
              activeFilterCount > 0 ? (
                <EmptyState
                  title="没有符合条件的题目"
                  className="explorer-empty"
                  action={
                    <button type="button" className="btn btn-sm" onClick={clearFilters}>
                      清除筛选
                    </button>
                  }
                />
              ) : undefined
            }
            isFetching={overview.isFetching}
            pagination={data.pagination}
            onPageChange={(page) => void guardedPatch({ page })}
            emptyReason={bankEmptyReason(urlState)}
          />
        </main>
      </div>

      <SelectionBar
        folders={data.folders}
        selected={selected}
        pending={bulkPending}
        error={bulkErrorText && selected.length > 0 ? bulkErrorText : null}
        basketOpen={basketOpen}
        onOpenBasket={() => setBasketOpen(true)}
        onMove={handleMoveQuestions}
        onDelete={handleDeleteQuestions}
        onClear={clearSelection}
        ownedScope={ownedScope}
        onSetVisibility={handleBatchVisibility}
      />

      {/* 抽屉开关在页面：选择清空时一并关上（见 basketOpen 的声明处）。 */}
      <SelectionBasket
        open={basketOpen}
        onClose={() => setBasketOpen(false)}
        items={selected}
        onMove={(index, offset) => setSelected((current) => moveOrderedItem(current, index, offset))}
        onRemove={(questionId) => setSelected((current) => current.filter((item) => item.id !== questionId))}
        onClear={clearSelection}
        onDelete={handleDeleteQuestions}
      />

      {variationDialogNode}

      {editorNodes}

      <TeacherProfileDialog
        profile={data.profile}
        subject={subject}
        stage={stage}
        open={profileOpen}
        pending={updateProfile.isPending}
        error={updateProfile.error ? describeBankError(updateProfile.error) : null}
        onSave={saveProfile}
        onClose={closeProfile}
      />
    </div>
  );
}
