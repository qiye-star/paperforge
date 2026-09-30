/**
 * 组卷草稿状态（docs/rebuild/12 §4.5，R4/R7/R20/R21）：单个 `useReducer` 取代旧
 * `PaperBuilder.tsx` 的 21 个 `useState`。所有条目排列/分值规则都委托给 `@jianti/domain`
 * 的 `paper/paper-items.ts`（`insertItems`/`moveUnit`/`moveToSection`/`redistribute`）——
 * 这里只负责：从 `BankQuestion` 取 `ItemMeta`、维护 `questions` 缓存、以及板块/预设/元信息
 * 这类不下放到 domain 层的编辑动作。
 *
 * `metaOf` 在 `addQuestions` 这类「同一次调用里插入的新题也要能查到自己的 meta」的场景下，
 * 必须查一个「已有缓存 + 本次新增」的合并 map（`insertItems` 内部对同批 `added` 里的题也会调用
 * `metaOf`，见 Task 7 的 `paper-items.ts` 注释与 controller ruling）。
 *
 * `ItemMeta.materialOrder` 不是 `BankQuestionOut` 的直接字段——`BankMaterialOut` 只有
 * `memberQuestionIds: string[]`（材料内小题的顺序），这题在材料里的序号 = 它的 id 在这个
 * 数组里的下标（查不到时是 null，理论上不应发生：卷上的题要么来自题库总览要么来自已保存的
 * 试卷，`material.memberQuestionIds` 应当总是包含它）。
 *
 * `paperFingerprint`/`toWriteBody` 只看 `title`/`subtitle`/`settings`/`items`——`questions`
 * 是渲染用缓存、`selectedQuestionId` 是浮动工具条的界面状态，两者都不影响「有没有改动」
 * （R24：选中状态不进脏指纹）；`limitNotice`（500 题上限的提示，M-4）同样不进。
 */
import {
  initialScore,
  insertItems,
  moveToSection,
  latestPublishedVersion,
  moveUnit,
  newPaperSettingsFor,
  redistribute,
  resolvePreset,
  removeItem as removeDraftItem,
  sectionForType,
  typeLabels,
  type DraftItem,
  type FetchedPreset,
  type ItemMeta,
  type PaperPresetKey,
  type PaperSectionSettings,
  type PaperSettings,
  type QuestionType,
} from "@jianti/domain";

import type { BankQuestion, Paper, PaperTemplate, PaperWriteRequest } from "@jianti/api-client";

export type PaperDraft = {
  paperId: string | null;
  folderId: string | null;
  title: string;
  subtitle: string;
  settings: PaperSettings;
  items: DraftItem[];
  /** 条目用到的卡片缓存（渲染用，不进指纹）。 */
  questions: Record<string, BankQuestion>;
  /** 浮动工具条选中的题（不进指纹，R24）。 */
  selectedQuestionId: string | null;
  /**
   * `GET /paper-presets` 拉回来的预设版本（阶段 14 D3；渲染用，不进指纹）。缺省 = 还没拉到 / 拉取失败，
   * 一律按内置 v1（`resolvePreset` 回落）。试卷按 `settings.presetVersion` 记录的版本解析，新选预设用最新已发布版本。
   */
  presets?: readonly FetchedPreset[];
  /**
   * 最近一次加题因为 500 题上限（`PAPER_ITEM_LIMIT`）被忽略了几道（M-4）；不进指纹、不进写入体，
   * 只给页面弹提示用。每次超出都换一个新对象（`seq` 递增），页面按引用变化弹提示；没超出时保持原引用。
   */
  limitNotice?: { dropped: number; seq: number } | null;
};

/** 每份试卷最多 500 题（契约 `PaperWriteIn.items[1..500]`，后端 `MAX_ITEMS`）。 */
export const PAPER_ITEM_LIMIT = 500;

/** 剔掉已在卷上的题与同批里重复的题（保持顺序）。 */
function notYetInPaper<T>(state: PaperDraft, candidates: readonly T[], idOf: (candidate: T) => string): T[] {
  const seen = new Set(state.items.map((item) => item.questionId));
  const fresh: T[] = [];
  for (const candidate of candidates) {
    const id = idOf(candidate);
    if (seen.has(id)) continue;
    seen.add(id);
    fresh.push(candidate);
  }
  return fresh;
}

/** 按顺序取能放下的；有被忽略的就换一个新的 `limitNotice`。 */
function capToLimit<T>(state: PaperDraft, fresh: T[]): { kept: T[]; limitNotice: PaperDraft["limitNotice"] } {
  const room = Math.max(0, PAPER_ITEM_LIMIT - state.items.length);
  if (fresh.length <= room) return { kept: fresh, limitNotice: state.limitNotice ?? null };
  return {
    kept: fresh.slice(0, room),
    limitNotice: { dropped: fresh.length - room, seq: (state.limitNotice?.seq ?? 0) + 1 },
  };
}

export type PaperAction =
  | { type: "hydrate"; paper: Paper }
  | { type: "setPresets"; presets: readonly FetchedPreset[] | undefined }
  | { type: "setTitle"; value: string }
  | { type: "setSubtitle"; value: string }
  | { type: "setPreset"; value: PaperPresetKey }
  | { type: "applyTemplate"; template: PaperTemplate }
  | { type: "resetSectionsToPreset" }
  | { type: "setColumns"; value: 1 | 2 }
  | { type: "setShowCandidateInfo"; value: boolean }
  | { type: "setNotice"; value: string }
  | { type: "addQuestions"; questions: BankQuestion[] }
  | { type: "applySmartFill"; additions: { sectionId: string; score: number; question: BankQuestion }[] }
  | { type: "removeItem"; id: string }
  | { type: "moveItem"; id: string; delta: -1 | 1 }
  | { type: "setItemScore"; id: string; score: number }
  | { type: "setItemSection"; id: string; sectionId: string }
  | { type: "addSection" }
  | { type: "removeSection"; id: string }
  | { type: "updateSection"; id: string; patch: Partial<Pick<PaperSectionSettings, "title" | "acceptedTypes" | "defaultScore">> }
  | { type: "selectQuestion"; id: string | null };

const ALL_QUESTION_TYPES = Object.keys(typeLabels) as QuestionType[];

/** `BankMaterialOut` 没有直接的 order 字段——组内序号 = 题目 id 在 `memberQuestionIds` 里的下标。 */
export function itemMetaFromQuestion(question: BankQuestion): ItemMeta {
  const materialId = question.material?.id ?? null;
  let materialOrder: number | null = null;
  if (question.material) {
    const index = question.material.memberQuestionIds.indexOf(question.id);
    materialOrder = index === -1 ? null : index;
  }
  return { type: question.type, materialId, materialOrder };
}

export function metaLookup(questions: Record<string, BankQuestion>): (id: string) => ItemMeta {
  return (id: string) => {
    const question = questions[id];
    if (!question) throw new Error(`paperReducer: unknown question in draft: ${id}`);
    return itemMetaFromQuestion(question);
  };
}

/** 生成一个不与现有板块 id 冲突的新 id（`addSection`，格式 `s-<随机>`）。 */
function newSectionId(existingIds: readonly string[]): string {
  let id: string;
  do {
    id = `s-${Math.random().toString(36).slice(2, 10)}`;
  } while (existingIds.includes(id));
  return id;
}

function cloneSection(section: PaperSectionSettings): PaperSectionSettings {
  return { ...section, acceptedTypes: [...section.acceptedTypes], scoreSequence: [...section.scoreSequence] };
}

/** 0 ≤ score ≤ 100 且是 0.5 的整数倍（浮点误差按 1e-9 容差判断）；NaN/Infinity 一律拒绝。 */
function isValidScore(score: number): boolean {
  if (!Number.isFinite(score)) return false;
  if (score < 0 || score > 100) return false;
  const doubled = score * 2;
  return Math.abs(doubled - Math.round(doubled)) < 1e-9;
}

/** 生成的 `PaperSettingsIO`（`scoreSequence` 可选）→ 领域 `PaperSettings`（必填），R2。 */
function normalizeSettings(settings: Paper["settings"]): PaperSettings {
  return {
    version: 1,
    presetKey: settings.presetKey,
    presetVersion: settings.presetVersion ?? 1,
    subject: settings.subject,
    stage: settings.stage,
    columns: settings.columns,
    showCandidateInfo: settings.showCandidateInfo,
    notice: settings.notice,
    sections: settings.sections.map((section) => ({
      id: section.id,
      title: section.title,
      acceptedTypes: [...section.acceptedTypes],
      defaultScore: section.defaultScore,
      scoreSequence: section.scoreSequence ?? [],
    })),
  };
}

/** 全新一份该学科/学段/预设键的设置（版本 = 该键最新已发布）——判断「新卷是否还没动过」与就位替换用。 */
export function freshSettings(settings: PaperSettings, presets: readonly FetchedPreset[] | undefined): PaperSettings {
  return newPaperSettingsFor(settings.subject, settings.stage, settings.presetKey, presets);
}

/** 试卷记录的版本对应的预设定义（拉不到 / 未知版本 = 内置 v1）。 */
function presetOf(state: PaperDraft) {
  return resolvePreset(state.settings.presetKey, state.settings.presetVersion, state.presets);
}

export function paperReducer(state: PaperDraft, action: PaperAction): PaperDraft {
  switch (action.type) {
    case "hydrate": {
      const paper = action.paper;
      const settings = normalizeSettings(paper.settings);
      const sectionRank = new Map(settings.sections.map((section, index) => [section.id, index]));
      const fallbackSectionId = settings.sections[0]!.id;
      // 稳定排序：按板块在 settings.sections 里的次序分组，同板块内维持 items 的原始相对顺序
      // （不能用 redistribute——那会按题型重新分配并重置分值，丢掉教师已经调过的分值与顺序）。
      const items = paper.items
        .map((item, originalIndex) => ({ item, originalIndex }))
        .sort((a, b) => {
          const rankA = sectionRank.get(a.item.sectionId) ?? -1;
          const rankB = sectionRank.get(b.item.sectionId) ?? -1;
          if (rankA !== rankB) return rankA - rankB;
          return a.originalIndex - b.originalIndex;
        })
        .map(({ item }): DraftItem => ({
          questionId: item.questionId,
          sectionId: sectionRank.has(item.sectionId) ? item.sectionId : fallbackSectionId,
          score: item.score,
        }));
      const questions: Record<string, BankQuestion> = {};
      for (const item of paper.items) questions[item.questionId] = item.question;
      return {
        presets: state.presets,
        paperId: paper.id,
        folderId: paper.folderId,
        title: paper.title,
        subtitle: paper.subtitle,
        settings,
        items,
        questions,
        selectedQuestionId: null,
      };
    }

    case "setPresets": {
      // 还没动过的新卷（没有 id、没有题、设置等于当前预设的全新设置）：拉到预设后就地换成最新已发布版本的
      // 板块/注意事项/栏数，免得「新卷用最新版」被首帧的内置 v1 抢先。已经动过的卷不动，只更新缓存。
      const untouched =
        state.paperId === null &&
        state.items.length === 0 &&
        JSON.stringify(state.settings) === JSON.stringify(freshSettings(state.settings, state.presets));
      return {
        ...state,
        presets: action.presets,
        settings: untouched ? freshSettings(state.settings, action.presets) : state.settings,
      };
    }

    case "setTitle":
      return { ...state, title: action.value };

    case "setSubtitle":
      return { ...state, subtitle: action.value };

    case "setPreset": {
      // 显式换预设 = 用它当前最新已发布版本（阶段 14 D3）；注意事项只在教师没改过时跟着换。
      const oldPreset = presetOf(state);
      const version = latestPublishedVersion(action.value, state.presets);
      const newPreset = resolvePreset(action.value, version, state.presets);
      const notice = state.settings.notice === oldPreset.notice ? newPreset.notice : state.settings.notice;
      return {
        ...state,
        settings: {
          ...state.settings,
          presetKey: action.value,
          presetVersion: version,
          columns: newPreset.style.columns,
          showCandidateInfo: true,
          notice,
        },
      };
    }

    case "applyTemplate": {
      const template = action.template;
      const sections: PaperSectionSettings[] = template.adjustables.sections.map((section) => ({
        id: section.id,
        title: section.title,
        acceptedTypes: [...section.acceptedTypes],
        defaultScore: section.defaultScore,
        scoreSequence: section.scoreSequence ?? [],
      }));
      const settings: PaperSettings = {
        ...state.settings,
        presetKey: template.presetKey,
        // 模板换了预设键 = 该键最新已发布版本；同一个键沿用本卷记录的版本。
        presetVersion:
          template.presetKey === state.settings.presetKey
            ? state.settings.presetVersion
            : latestPublishedVersion(template.presetKey, state.presets),
        columns: template.adjustables.columns,
        showCandidateInfo: template.adjustables.showCandidateInfo,
        notice: template.adjustables.notice,
        sections,
      };
      const items = redistribute(state.items, sections, metaLookup(state.questions));
      return { ...state, settings, items };
    }

    case "resetSectionsToPreset": {
      const preset = presetOf(state);
      const sections = preset.sections.map(cloneSection);
      const items = redistribute(state.items, sections, metaLookup(state.questions));
      return { ...state, settings: { ...state.settings, sections }, items };
    }

    case "setColumns":
      return { ...state, settings: { ...state.settings, columns: action.value } };

    case "setShowCandidateInfo":
      return { ...state, settings: { ...state.settings, showCandidateInfo: action.value } };

    case "setNotice":
      return { ...state, settings: { ...state.settings, notice: action.value } };

    case "addQuestions": {
      // 已在卷上 / 同批重复的题本来就会被 insertItems 忽略——先剔掉，免得它们占掉 500 题上限的名额。
      const fresh = notYetInPaper(state, action.questions, (question) => question.id);
      const { kept, limitNotice } = capToLimit(state, fresh);
      if (kept.length === 0) return limitNotice === (state.limitNotice ?? null) ? state : { ...state, limitNotice };
      const questions = { ...state.questions };
      for (const question of kept) questions[question.id] = question;
      const added = kept.map((question) => ({ questionId: question.id, meta: itemMetaFromQuestion(question) }));
      const items = insertItems(state.items, state.settings.sections, added, metaLookup(questions));
      return { ...state, items, questions, limitNotice };
    }

    case "applySmartFill": {
      const fresh = notYetInPaper(state, action.additions, (addition) => addition.question.id);
      const { kept, limitNotice } = capToLimit(state, fresh);
      const questions = { ...state.questions };
      for (const addition of kept) questions[addition.question.id] = addition.question;
      const sections = state.settings.sections;
      const knownSectionIds = new Set(sections.map((section) => section.id));
      const countBySection = new Map<string, number>();
      for (const item of state.items) countBySection.set(item.sectionId, (countBySection.get(item.sectionId) ?? 0) + 1);
      let items = state.items;
      for (const addition of kept) {
        let { sectionId, score } = addition;
        // M-2：请求在路上时教师删掉了这个板块——按题型重新归到 sectionForType 的板块、分值取那个板块的初始分
        // （跟 addQuestions 一样的规则），否则它排到最后、保存时 sectionId ∉ settings.sections 被 422 拒绝。
        if (!knownSectionIds.has(sectionId)) {
          sectionId = sectionForType(sections, addition.question.type);
          const target = sections.find((section) => section.id === sectionId)!;
          score = initialScore(target, countBySection.get(sectionId) ?? 0);
        }
        countBySection.set(sectionId, (countBySection.get(sectionId) ?? 0) + 1);
        items = [...items, { questionId: addition.question.id, sectionId, score }];
      }
      // R16 的补齐是「按板块轮转」返回的（choice/answer/choice/answer/…），字面顺序追加会打断
      // 「数组按 settings.sections 顺序分组」这条不变式（fix round 1 CRITICAL：之后 moveItem 在
      // 板块边界判断上会静默失效）。智能补齐永不带材料（R16 候选池排除带材料的题），所以只需要
      // 按板块次序做一次稳定排序——同板块内相对顺序（含原有条目与新追加条目的先后）保持不变，
      // 不需要 `removeSection` 那种"移动条目要排到末尾"的次级排序键。
      const rankOf = new Map(state.settings.sections.map((section, index) => [section.id, index]));
      items = items
        .slice()
        .sort((a, b) => (rankOf.get(a.sectionId) ?? Number.POSITIVE_INFINITY) - (rankOf.get(b.sectionId) ?? Number.POSITIVE_INFINITY));
      return { ...state, items, questions, limitNotice };
    }

    case "removeItem":
      return { ...state, items: removeDraftItem(state.items, action.id) };

    case "moveItem":
      return { ...state, items: moveUnit(state.items, action.id, action.delta, metaLookup(state.questions)) };

    case "setItemScore": {
      if (!isValidScore(action.score)) return state;
      const items = state.items.map((item) => (item.questionId === action.id ? { ...item, score: action.score } : item));
      return { ...state, items };
    }

    case "setItemSection": {
      const items = moveToSection(state.items, state.settings.sections, action.id, action.sectionId, metaLookup(state.questions));
      return { ...state, items };
    }

    case "addSection": {
      const id = newSectionId(state.settings.sections.map((section) => section.id));
      const section: PaperSectionSettings = {
        id,
        title: "自定义板块",
        acceptedTypes: [...ALL_QUESTION_TYPES],
        defaultScore: 5,
        scoreSequence: [],
      };
      return { ...state, settings: { ...state.settings, sections: [...state.settings.sections, section] } };
    }

    case "removeSection": {
      const sections = state.settings.sections;
      if (sections.length <= 1) return state;
      const index = sections.findIndex((section) => section.id === action.id);
      if (index === -1) return state;
      // 并入前一板块；删的是第一个板块时并入后一个。
      const targetIndex = index > 0 ? index - 1 : index + 1;
      const targetSectionId = sections[targetIndex]!.id;
      const newSections = sections.filter((section) => section.id !== action.id);
      const rankOf = new Map(newSections.map((section, i) => [section.id, i]));
      // §4.5：并入目标板块的「末尾」，不是随便哪个位置——排序键三层：板块次序 → 是否是被并入的
      // 条目（并入的排在目标板块自己原有条目之后）→ 原始下标（同一层内维持相对顺序，材料组因为
      // 组内条目原本就连续、moved 标记又一致，排序后仍然整体挨在一起、不会被拆散）。
      const items = state.items
        .map((item, originalIndex) => {
          const moved = item.sectionId === action.id;
          return { item: moved ? { ...item, sectionId: targetSectionId } : item, moved, originalIndex };
        })
        .sort((a, b) => {
          const rankA = rankOf.get(a.item.sectionId) ?? Number.POSITIVE_INFINITY;
          const rankB = rankOf.get(b.item.sectionId) ?? Number.POSITIVE_INFINITY;
          if (rankA !== rankB) return rankA - rankB;
          if (a.moved !== b.moved) return a.moved ? 1 : -1;
          return a.originalIndex - b.originalIndex;
        })
        .map(({ item }) => item);
      return { ...state, settings: { ...state.settings, sections: newSections }, items };
    }

    case "updateSection": {
      const sections = state.settings.sections.map((section) =>
        section.id === action.id ? { ...section, ...action.patch } : section,
      );
      return { ...state, settings: { ...state.settings, sections } };
    }

    case "selectQuestion":
      return { ...state, selectedQuestionId: action.id };

    default:
      return state;
  }
}

/** JSON.stringify({title, subtitle, settings, items})——`questions`/`selectedQuestionId` 故意不进指纹。 */
export function paperFingerprint(state: PaperDraft): string {
  return JSON.stringify({ title: state.title, subtitle: state.subtitle, settings: state.settings, items: state.items });
}

export function toWriteBody(state: PaperDraft): PaperWriteRequest {
  return {
    title: state.title,
    subtitle: state.subtitle,
    settings: {
      version: 1,
      presetKey: state.settings.presetKey,
      presetVersion: state.settings.presetVersion ?? 1,
      subject: state.settings.subject,
      stage: state.settings.stage,
      columns: state.settings.columns,
      showCandidateInfo: state.settings.showCandidateInfo,
      notice: state.settings.notice,
      sections: state.settings.sections.map((section) => ({
        id: section.id,
        title: section.title,
        acceptedTypes: [...section.acceptedTypes],
        defaultScore: section.defaultScore,
        scoreSequence: [...section.scoreSequence],
      })),
    },
    items: state.items.map((item) => ({ questionId: item.questionId, sectionId: item.sectionId, score: item.score })),
  };
}

export type SaveStatus = "idle" | "dirty" | "saving" | "saved" | "error";

export function deriveSaveStatus(args: {
  fingerprint: string;
  savedFingerprint: string | null;
  hasItems: boolean;
  saving: boolean;
  failed: boolean;
}): SaveStatus {
  if (args.saving) return "saving";
  if (args.failed) return "error";
  if (args.savedFingerprint !== null && args.savedFingerprint === args.fingerprint) return "saved";
  if (args.savedFingerprint === null && !args.hasItems) return "idle";
  return "dirty";
}
