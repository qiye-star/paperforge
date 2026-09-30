/**
 * 组卷预设页的纯逻辑：按预设键分组、定义 <-> 表单的转换（样式区是按定义形状生成的通用「键 / 值」编辑，不逐个手写
 * PaperStyle 字段）、表单校验、错误码文案（docs/rebuild/14 §4.3）。错误只按 `ApiError.code` 分支。
 */
import {
  ApiError,
  type PlatformPresetVersion,
  type PresetDefinition,
  type PresetSectionDefinition,
  type PresetVersionStatus,
} from "@jianti/api-client";

export const STATUS_LABEL: Readonly<Record<PresetVersionStatus, string>> = {
  draft: "草稿",
  published: "已发布",
  retired: "已停用",
};

export interface PresetGroup {
  key: string;
  /** 用最新一个非停用（否则最新）版本的名称当展示名。 */
  name: string;
  versions: PlatformPresetVersion[];
  publishedVersion: number | null;
}

/** 组内版本号降序；组之间按键排序（稳定）。 */
export function groupByKey(list: readonly PlatformPresetVersion[]): PresetGroup[] {
  const map = new Map<string, PlatformPresetVersion[]>();
  for (const version of list) map.set(version.key, [...(map.get(version.key) ?? []), version]);
  return [...map.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([key, versions]) => {
      const sorted = [...versions].sort((a, b) => b.version - a.version);
      const published = sorted.find((item) => item.status === "published");
      const display = published ?? sorted.find((item) => item.status !== "retired") ?? sorted[0];
      return { key, name: display?.definition.name ?? key, versions: sorted, publishedVersion: published?.version ?? null };
    });
}

// ---- 表单 ----

export type StyleKind = "number" | "boolean" | "string";
export type StyleValue = number | boolean | string;

export interface SectionForm {
  id: string;
  title: string;
  defaultScore: string;
  acceptedTypes: string[];
  /** 逗号分隔的数字；留空 = 没有逐题分值序列。 */
  scoreSequence: string;
}

export interface PresetForm {
  name: string;
  description: string;
  notice: string;
  compact: boolean;
  /** 逗号 / 顿号分隔的考生信息栏字段。 */
  infoFields: string;
  sections: SectionForm[];
  /** 样式：按定义里每个键当前值的类型渲染；数字以字符串存放，转换时再校验。 */
  style: Record<string, string | boolean>;
  note: string;
}

export function styleKindOf(value: unknown): StyleKind {
  if (typeof value === "number") return "number";
  if (typeof value === "boolean") return "boolean";
  return "string";
}

function splitList(text: string): string[] {
  return text
    .split(/[,，、\s]+/)
    .map((part) => part.trim())
    .filter(Boolean);
}

export function formFromDefinition(definition: PresetDefinition, note = ""): PresetForm {
  const style: Record<string, string | boolean> = {};
  for (const [key, value] of Object.entries(definition.style)) {
    style[key] = typeof value === "boolean" ? value : String(value);
  }
  return {
    name: definition.name,
    description: definition.description,
    notice: definition.notice,
    compact: definition.compact,
    infoFields: definition.infoFields.join("、"),
    sections: definition.sections.map((section) => ({
      id: section.id,
      title: section.title,
      defaultScore: String(section.defaultScore),
      acceptedTypes: [...section.acceptedTypes],
      scoreSequence: section.scoreSequence.join("、"),
    })),
    style,
    note,
  };
}

export type BuildResult = { ok: true; definition: PresetDefinition } | { ok: false; errors: string[] };

function parseNumber(text: string): number | null {
  if (text.trim() === "") return null;
  const value = Number(text);
  return Number.isFinite(value) ? value : null;
}

/**
 * 表单 → 定义。`base` 提供样式键的类型与顺序（数字键转数字、布尔键保持布尔、其余保持字符串），
 * 因此新增样式字段时前端不需要改这里。校验只挡明显的错误；其余（枚举取值、范围）交给服务端 422。
 */
export function buildDefinition(form: PresetForm, base: PresetDefinition): BuildResult {
  const errors: string[] = [];
  if (!form.name.trim()) errors.push("预设名称不能为空");
  if (form.sections.length === 0) errors.push("至少要有一个板块");
  const ids = new Set<string>();
  form.sections.forEach((section, index) => {
    const label = `第 ${index + 1} 个板块`;
    if (!section.id.trim()) errors.push(`${label}的标识不能为空`);
    else if (ids.has(section.id.trim())) errors.push(`${label}的标识「${section.id.trim()}」重复了`);
    ids.add(section.id.trim());
    if (!section.title.trim()) errors.push(`${label}的标题不能为空`);
    const score = parseNumber(section.defaultScore);
    if (score === null || score < 0) errors.push(`${label}的默认分值需要是不小于 0 的数字`);
    if (section.acceptedTypes.length === 0) errors.push(`${label}至少要允许一种题型`);
    if (section.scoreSequence.trim() !== "" && splitList(section.scoreSequence).some((part) => parseNumber(part) === null)) {
      errors.push(`${label}的逐题分值序列里有不是数字的内容`);
    }
  });

  const style: Record<string, StyleValue> = {};
  for (const [key, original] of Object.entries(base.style)) {
    const raw = form.style[key];
    const kind = styleKindOf(original);
    if (kind === "boolean") style[key] = raw === true;
    else if (kind === "number") {
      const value = parseNumber(String(raw ?? ""));
      if (value === null) errors.push(`样式「${key}」需要填写数字`);
      else style[key] = value;
    } else style[key] = String(raw ?? "");
  }
  if (errors.length > 0) return { ok: false, errors };

  const sections: PresetSectionDefinition[] = form.sections.map((section) => ({
    id: section.id.trim(),
    title: section.title.trim(),
    defaultScore: Number(section.defaultScore),
    acceptedTypes: section.acceptedTypes as PresetSectionDefinition["acceptedTypes"],
    scoreSequence: splitList(section.scoreSequence).map(Number),
  }));
  return {
    ok: true,
    definition: {
      name: form.name.trim(),
      description: form.description,
      notice: form.notice,
      compact: form.compact,
      infoFields: splitList(form.infoFields),
      sections,
      style: style as unknown as PresetDefinition["style"],
    },
  };
}

/** 各预设里某个字符串样式键出现过的取值（去重），给文本框做候选提示。 */
export function seenStringValues(list: readonly PlatformPresetVersion[], key: string): string[] {
  const out = new Set<string>();
  for (const version of list) {
    const value = (version.definition.style as unknown as Record<string, unknown>)[key];
    if (typeof value === "string" && value !== "") out.add(value);
  }
  return [...out];
}

export function newSection(existing: readonly SectionForm[]): SectionForm {
  let n = existing.length + 1;
  while (existing.some((section) => section.id === `section-${n}`)) n += 1;
  return { id: `section-${n}`, title: "新板块", defaultScore: "5", acceptedTypes: ["single"], scoreSequence: "" };
}

// ---- 错误 ----

const PRESET_ERRORS: Readonly<Record<string, string>> = {
  preset_last_published: "这是这套预设唯一的已发布版本，不能停用。先发布另一个版本，再停用这一个。",
  preset_version_not_draft: "只有草稿版本可以修改或发布；已发布的版本不能再改，请以它为基础新建一个版本。",
  preset_version_not_published: "只有已发布的版本可以停用，这个版本的状态已经变了，请刷新后再看。",
  not_found: "这套预设或这个版本不存在，请刷新页面。",
  forbidden: "当前账号没有维护组卷预设的权限。",
};

export interface DescribedPresetError {
  message: string;
  /** 服务端 422 的逐字段问题（`extra.errors`），原样列出便于运营对着改。 */
  fieldErrors: string[];
}

export function formatValidationErrors(error: ApiError): string[] {
  const raw = error.extra.errors;
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((entry) => {
    if (typeof entry !== "object" || entry === null) return [];
    const { loc, msg } = entry as { loc?: unknown; msg?: unknown };
    const path = Array.isArray(loc)
      ? loc.filter((part) => part !== "body" && part !== "definition").join(".")
      : "";
    return [`${path || "定义"}：${typeof msg === "string" ? msg : "取值不合法"}`];
  });
}

export function describePresetError(error: unknown): DescribedPresetError {
  if (!(error instanceof ApiError)) return { message: "网络异常，请稍后重试", fieldErrors: [] };
  if (error.code === "validation_failed") {
    return { message: "服务端校验没有通过，请按下面的提示修改：", fieldErrors: formatValidationErrors(error) };
  }
  return { message: PRESET_ERRORS[error.code] ?? `操作失败（${error.code}）`, fieldErrors: [] };
}
