// 组卷预设（docs/rebuild/12 §4.4，R1/R19/R21）。
//
// 四套预设键固定且唯一数据源在这里：教师端所有版式选择、板块默认值都从 `PAPER_PRESETS` 取，
// 后端只有 `PaperPreset` 枚举用来校验 `presetKey`（样式只在渲染时用，后端不排版）。
// 样式数值逐字段等于旧 `lib/paper-templates.ts` 的对应模板，由 `paper-presets.test.ts` 与
// `__golden__/paper-preset-golden.json` 钉住；展示名用新名（旧模板名仍留在黄金数据里，
// 测试里用新名覆盖后比较，见该测试文件顶部注释）。

import type { EducationStage } from "../education-taxonomy";
import type { QuestionType } from "../question-types";
import { defaultPaperStyle, type PaperStyle } from "./paper-style";

/** 正式考试卷的样式基底（中考/高考预设共用），照抄 `lib/paper-templates.ts:162-181`。
 * 不属于 `paper-style.ts` 的冻结导出接口（§4.4），只在这里组装两套考试预设，不对外导出。 */
const examPaperStyle: PaperStyle = {
  ...defaultPaperStyle,
  marginTop: 16,
  marginRight: 17,
  marginBottom: 18,
  marginLeft: 22,
  bodySize: 10.5,
  lineHeight: 1.8,
  titleSize: 22,
  sectionTitleSize: 12.5,
  headerStyle: "exam",
  headerDivider: "none",
  headerLabel: "",
  noticeStyle: "plain",
  showBindingLine: false,
  questionGap: 4,
  sectionGap: 9,
  scoreStyle: "hidden",
  footerText: "",
};

export type PaperPresetKey = "zhongkao_math" | "gaokao_math" | "daily_homework" | "classroom_quiz";

export type PaperSectionSettings = {
  id: string;
  title: string;
  acceptedTypes: QuestionType[];
  defaultScore: number;
  scoreSequence: number[];
};

export type PaperSettings = {
  version: 1;
  presetKey: PaperPresetKey;
  /** 试卷创建时采用的预设版本（阶段 14 D3）；缺省 = 1（旧试卷）。 */
  presetVersion?: number;
  subject: string;
  stage: EducationStage;
  columns: 1 | 2;
  showCandidateInfo: boolean;
  notice: string;
  sections: PaperSectionSettings[];
};

export type PaperPreset = {
  key: PaperPresetKey;
  name: string;
  description: string;
  style: PaperStyle;
  compact: boolean;
  notice: string;
  infoFields: string[];
  sections: PaperSectionSettings[];
};

/** 顺序：中考数学、高考数学、日常作业、课堂测试。深冻结——教师端一律走 `newPaperSettings` 的拷贝。 */
export const PAPER_PRESETS: readonly PaperPreset[] = deepFreeze([
  {
    key: "zhongkao_math",
    name: "中考数学",
    description: "150 分正式试卷，选择、填空、解答三板块。",
    style: { ...examPaperStyle },
    compact: false,
    notice: "1. 本试卷含三个大题，请在规定区域内作答。\n2. 解答题须写出必要的计算、证明或推理过程。",
    infoFields: ["姓名", "班级", "准考证号"],
    sections: [
      { id: "choice", title: "选择题", acceptedTypes: ["single", "multiple"], defaultScore: 4, scoreSequence: [] },
      { id: "fill", title: "填空题", acceptedTypes: ["fill"], defaultScore: 4, scoreSequence: [] },
      {
        id: "answer",
        title: "解答题",
        acceptedTypes: ["answer"],
        defaultScore: 10,
        scoreSequence: [10, 10, 10, 10, 12, 12, 14],
      },
    ],
  },
  {
    key: "gaokao_math",
    name: "高考数学",
    description: "150 分正式试卷，按上海模考常见板块与分值排版。",
    style: { ...examPaperStyle },
    compact: false,
    notice: "考生应在答题纸相应位置作答；解答题必须写出必要步骤。",
    infoFields: ["姓名", "班级", "准考证号"],
    sections: [
      {
        id: "fill",
        title: "填空题",
        acceptedTypes: ["fill"],
        defaultScore: 4,
        scoreSequence: [4, 4, 4, 4, 4, 4, 5, 5, 5, 5, 5, 5],
      },
      {
        id: "choice",
        title: "选择题",
        acceptedTypes: ["single", "multiple"],
        defaultScore: 4,
        scoreSequence: [4, 4, 5, 5],
      },
      {
        id: "answer",
        title: "解答题",
        acceptedTypes: ["answer"],
        defaultScore: 14,
        scoreSequence: [14, 14, 14, 18, 18],
      },
    ],
  },
  {
    key: "daily_homework",
    name: "日常作业",
    description: "弱化考试信息，题目紧凑排列并保留作答空间。",
    style: { ...defaultPaperStyle, headerStyle: "minimal", noticeStyle: "plain", questionGap: 4, sectionGap: 6, showPageNumber: false },
    compact: true,
    notice: "独立完成，写清必要步骤；订正时请使用不同颜色。",
    infoFields: ["姓名", "日期"],
    sections: [
      { id: "basic", title: "基础练习", acceptedTypes: ["single", "multiple", "fill"], defaultScore: 5, scoreSequence: [] },
      { id: "practice", title: "综合练习", acceptedTypes: ["answer"], defaultScore: 10, scoreSequence: [] },
    ],
  },
  {
    key: "classroom_quiz",
    name: "课堂测试",
    description: "适合单元测或随堂测，板块清晰、信息精简。",
    style: { ...defaultPaperStyle, headerStyle: "classic", marginTop: 15, marginBottom: 15, questionGap: 4, sectionGap: 6 },
    compact: true,
    notice: "请在规定时间内完成，保持卷面整洁。",
    infoFields: ["姓名", "班级", "得分"],
    sections: [
      { id: "objective", title: "客观题", acceptedTypes: ["single", "multiple", "fill"], defaultScore: 5, scoreSequence: [] },
      { id: "subjective", title: "解答题", acceptedTypes: ["answer"], defaultScore: 10, scoreSequence: [] },
    ],
  },
]);

function deepFreeze<T>(value: T): T {
  if (Array.isArray(value)) {
    value.forEach(deepFreeze);
  } else if (value !== null && typeof value === "object") {
    for (const key of Object.keys(value as object)) {
      deepFreeze((value as Record<string, unknown>)[key]);
    }
  }
  return Object.freeze(value);
}

export function presetByKey(key: PaperPresetKey): PaperPreset {
  const preset = PAPER_PRESETS.find((p) => p.key === key);
  if (!preset) throw new Error(`unknown paper preset: ${key}`);
  return preset;
}

/** R19：数学 + 初中 → 中考数学；数学 + 高中 → 高考数学；其余 → 课堂测试。 */
export function defaultPresetFor(subject: string, stage: EducationStage): PaperPresetKey {
  if (subject === "数学" && stage === "middle") return "zhongkao_math";
  if (subject === "数学" && stage === "high") return "gaokao_math";
  return "classroom_quiz";
}

/** 深拷贝一份板块设置，避免调用方改动泄漏回冻结的预设常量。 */
function cloneSections(sections: PaperSectionSettings[]): PaperSectionSettings[] {
  return sections.map((section) => ({
    ...section,
    acceptedTypes: [...section.acceptedTypes],
    scoreSequence: [...section.scoreSequence],
  }));
}

/**
 * 新卷设置。`chosen`（版本 + 已解析的预设）给了就按它取板块/注意事项/栏数并记进 `presetVersion`；
 * 没给 = 内置 v1。从拉回来的预设里挑「最新已发布」用 `paper-preset-resolve.ts` 的 `newPaperSettingsFor`。
 */
export function newPaperSettings(
  subject: string,
  stage: EducationStage,
  key?: PaperPresetKey,
  chosen?: { version: number; preset: PaperPreset },
): PaperSettings {
  const presetKey = key ?? defaultPresetFor(subject, stage);
  const preset = chosen?.preset ?? presetByKey(presetKey);
  return {
    version: 1,
    presetKey,
    presetVersion: chosen?.version ?? 1,
    subject,
    stage,
    columns: preset.style.columns,
    showCandidateInfo: true,
    notice: preset.notice,
    sections: cloneSections(preset.sections),
  };
}

/** 预设样式 + `settings.columns` 覆盖。`preset` 给了就用它（按试卷记录的版本解析出来的），否则内置 v1。 */
export function effectiveStyle(settings: PaperSettings, preset: PaperPreset = presetByKey(settings.presetKey)): PaperStyle {
  return { ...preset.style, columns: settings.columns };
}
