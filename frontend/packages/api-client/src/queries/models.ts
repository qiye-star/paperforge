/**
 * `GET /models` 模型配置列表（docs/plan/10 §2.2，上传工作台的 `ModelSelectPanel` 用）。
 *
 * 操作名对应生成的 schema：`listModelProfiles`。响应体是
 * `jianti_api__routers__models__ModelProfileListOut`（`{items, defaultProfileId}`），
 * 与 `/platform/*` 那个同名不同结构的类型不是一回事——这里用带模块前缀的那个名字。
 */
import { useQuery } from "@tanstack/react-query";

import type { components } from "../generated/schema";
import { apiFetchJson } from "../http";
import { qk } from "./keys";

export type ModelProfile = components["schemas"]["ModelProfileOut"];
export type ModelProfileList = components["schemas"]["jianti_api__routers__models__ModelProfileListOut"];

export async function fetchModelProfiles(): Promise<ModelProfileList> {
  return apiFetchJson<ModelProfileList>("/models");
}

export function useModelProfiles() {
  return useQuery({ queryKey: qk.modelProfiles(), queryFn: fetchModelProfiles });
}
