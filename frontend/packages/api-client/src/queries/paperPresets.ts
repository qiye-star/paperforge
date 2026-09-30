/**
 * 组卷预设的版本（阶段 14 D3，E4）——教师端只读。
 *
 *   `fetchPaperPresets()`/`usePaperPresets()` → GET /paper-presets   已发布 + 已停用版本（草稿不返回）
 *
 * 试卷记录创建时的版本（`settings.presetVersion`），排版按 `(key, version)` 解析：用这里拉回来的定义，
 * 拉取失败或版本未知就回落 `@jianti/domain` 内置的 v1（`resolvePreset`）——**拉取失败不阻断组卷**，
 * 所以这个 query 关掉重试、不把错误抛给界面。
 *
 * 类型一律从生成的 `components["schemas"]` 取（frontend/CLAUDE.md 硬规则）。
 */
import { useQuery } from "@tanstack/react-query";

import type { components } from "../generated/schema";
import { apiFetchJson } from "../http";
import { qk } from "./keys";

export type PaperPresetVersion = components["schemas"]["PaperPresetVersionOut"];
export type PaperPresetsResponse = components["schemas"]["PaperPresetsOut"];

export async function fetchPaperPresets(): Promise<PaperPresetsResponse> {
  // 只试一次：拉取失败要立刻回落内置 v1，不能让组卷等网络重试的退避（见文件头）。
  return apiFetchJson<PaperPresetsResponse>("/paper-presets", { maxAttempts: 1 });
}

/** 预设变更很少：5 分钟内不重取；失败不重试（`retry: false`），调用方看 `data` 是否为空决定回落。 */
export function usePaperPresets() {
  return useQuery({
    queryKey: qk.paperPresets(),
    queryFn: fetchPaperPresets,
    staleTime: 5 * 60_000,
    retry: false,
    // 出错后别在每个新挂载的观察者上重试：调用方用「是否还在 pending」当门，重试会让门反复关上。
    retryOnMount: false,
  });
}
