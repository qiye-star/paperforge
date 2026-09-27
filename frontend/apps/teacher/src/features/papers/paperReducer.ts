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
 * （R24：选中状态不进脏指纹）。
 */
import {
  insertItems,
  moveToSection,
  moveUnit,
  presetByKey,
  redistribute,
  removeItem as removeDraftItem,
  typeLabels,
  type DraftItem,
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
};

export type PaperAction =
  | { type: "hydrate"; paper: Paper }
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
function itemMetaFromQuestion(question: BankQuestion): ItemMeta {
  const materialId = question.material?.id ?? null;
  let materialOrder: number | null = null;
  if (question.material) {
    const index = question.material.memberQuestionIds.indexOf(question.id);
    materialOrder = index === -1 ? null : index;
  }
  return { type: question.type, materialId, materialOrder };
}

function metaLookup(questions: Record<string, BankQuestion>): (id: string) => ItemMeta {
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

    case "setTitle":
      return { ...state, title: action.value };

    case "setSubtitle":
      return { ...state, subtitle: action.value };

    case "setPreset": {
      const oldPreset = presetByKey(state.settings.presetKey);
      const newPreset = presetByKey(action.value);
      const notice = state.settings.notice === oldPreset.notice ? newPreset.notice : state.settings.notice;
      return {
        ...state,
        settings: {
          ...state.settings,
          presetKey: action.value,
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
        columns: template.adjustables.columns,
        showCandidateInfo: template.adjustables.showCandidateInfo,
        notice: template.adjustables.notice,
        sections,
      };
      const items = redistribute(state.items, sections, metaLookup(state.questions));
      return { ...state, settings, items };
    }

    case "resetSectionsToPreset": {
      const preset = presetByKey(state.settings.presetKey);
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
      const questions = { ...state.questions };
      for (const question of action.questions) questions[question.id] = question;
      const added = action.questions.map((question) => ({ questionId: question.id, meta: itemMetaFromQuestion(question) }));
      const items = insertItems(state.items, state.settings.sections, added, metaLookup(questions));
      return { ...state, items, questions };
    }

    case "applySmartFill": {
      const questions = { ...state.questions };
      for (const addition of action.additions) questions[addition.question.id] = addition.question;
      let items = state.items;
      for (const addition of action.additions) {
        if (items.some((item) => item.questionId === addition.question.id)) continue;
        items = [...items, { questionId: addition.question.id, sectionId: addition.sectionId, score: addition.score }];
      }
      return { ...state, items, questions };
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
      const items = state.items
        .map((item) => (item.sectionId === action.id ? { ...item, sectionId: targetSectionId } : item))
        // 稳定排序：把改了板块的条目挪进目标板块所在的分组区间，维持「按板块顺序分组」的不变式；
        // 同一板块内相对顺序不变（Array.prototype.sort 自 ES2019 起是稳定排序）。
        .slice()
        .sort((a, b) => (rankOf.get(a.sectionId) ?? 0) - (rankOf.get(b.sectionId) ?? 0));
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
