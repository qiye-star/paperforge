// 预设版本解析（阶段 14 D3，E4）。
//
// 预设定义从「只有前端冻结常量」变成「DB 里按版本存」：试卷在 `settings.presetVersion` 记录创建时的版本，
// 排版时按 `(key, version)` 取定义。解析规则：
//   1. 拉回来的定义里有 `(key, version)` → 用它；
//   2. 没有（拉取失败 / 还没回来 / 版本号未知）→ 回落本包内置的 v1 常量（`presetByKey`）。
// 永远不抛错、不阻断组卷——内置 v1 与后端播种的 v1 由 `paper-preset-v1.test.ts` 钉住一致。

import type { EducationStage } from "../education-taxonomy";
import {
  PAPER_PRESETS,
  defaultPresetFor,
  newPaperSettings,
  presetByKey,
  type PaperPreset,
  type PaperPresetKey,
  type PaperSettings,
} from "./paper-presets";

/** 一份预设定义 = 去掉 `key` 的 `PaperPreset`（`key` 与 `version` 是 DB 行的独立列）。 */
export type PaperPresetDefinition = Omit<PaperPreset, "key">;

/** `GET /paper-presets` 的一项（结构上兼容生成的 `PaperPresetVersionOut`）。 */
export type FetchedPreset = {
  key: string;
  version: number;
  /** `published` = 可用于新建试卷；`retired` = 只为解析旧试卷而保留。缺省按 `published`。 */
  status?: string;
  definition: PaperPresetDefinition;
};

/** 没记录版本的旧试卷一律 v1。 */
export const DEFAULT_PRESET_VERSION = 1;

/** `(key, version)` 对应的预设；`version` 缺省 = 1；找不到 = 内置 v1。 */
export function resolvePreset(
  key: PaperPresetKey,
  version: number | undefined,
  fetched: readonly FetchedPreset[] | undefined,
): PaperPreset {
  const wanted = version ?? DEFAULT_PRESET_VERSION;
  const hit = fetched?.find((entry) => entry.key === key && entry.version === wanted);
  if (hit) return { key, ...hit.definition };
  return presetByKey(key);
}

/** 新建试卷用的版本：该键最大的已发布版本；没有 = 1。 */
export function latestPublishedVersion(key: PaperPresetKey, fetched: readonly FetchedPreset[] | undefined): number {
  let latest = DEFAULT_PRESET_VERSION;
  for (const entry of fetched ?? []) {
    if (entry.key === key && (entry.status ?? "published") === "published" && entry.version > latest) {
      latest = entry.version;
    }
  }
  return latest;
}

/** 四套预设（固定顺序）各自最新已发布版本的定义——「版式预设」菜单用。 */
export function latestPresets(fetched: readonly FetchedPreset[] | undefined): PaperPreset[] {
  return PAPER_PRESETS.map((builtin) =>
    resolvePreset(builtin.key, latestPublishedVersion(builtin.key, fetched), fetched),
  );
}

/** 按拉回来的预设新建试卷设置：键缺省按学科/学段选（R19），版本取该键最大的已发布版本。 */
export function newPaperSettingsFor(
  subject: string,
  stage: EducationStage,
  key: PaperPresetKey | undefined,
  fetched: readonly FetchedPreset[] | undefined,
): PaperSettings {
  const presetKey = key ?? defaultPresetFor(subject, stage);
  const version = latestPublishedVersion(presetKey, fetched);
  return newPaperSettings(subject, stage, presetKey, { version, preset: resolvePreset(presetKey, version, fetched) });
}
