/**
 * 14-FC2：名册 CSV 导入（校管 / 任教教师，`POST /classes/{classId}/roster/import`，operationId `importClassRoster`）。
 *
 * multipart 请求：`file`（≤ 2MB）、`mode=roster|account`、`dryRun`。这里**不用** `jsonRequest`——`FormData` 由浏览器自己带
 * boundary，不能手设 `Content-Type`。仍走 `apiFetch`（鉴权头、401 静默刷新、错误信封解析）。
 *
 * 重试语义：`dryRun=true` 是只读预览，标幂等、网络抖动可自动重试；真实导入（尤其 `account` 模式会建 Casdoor 账号并一次性
 * 返回初始密码）**不重试**，否则一次网络超时可能造成重复建号。
 *
 * 初始密码只在本次响应里，所以两个 mutation 都 `gcTime: 0`：结果不在 mutation 缓存里多留一秒；调用方关闭对话框时
 * 自己丢掉持有的结果并 `reset()`。真实导入成功后失效 `["classes"]`（班级列表人数、详情名册）。
 */
import { useMutation, useQueryClient } from "@tanstack/react-query";

import type { components } from "../generated/schema";
import { apiFetchJson } from "../http";
import { invalidateClasses } from "./classes";

type Schemas = components["schemas"];

export type RosterImportResult = Schemas["RosterImportOut"];
export type RosterImportMode = RosterImportResult["mode"];
export type RosterRowError = Schemas["RosterRowErrorOut"];
export type RosterRowPreview = Schemas["RosterRowPreviewOut"];
export type RosterRowNote = Schemas["RosterRowNoteOut"];
export type RosterAccount = Schemas["RosterAccountOut"];

/** 与服务端一致的上限；客户端先挡，服务端仍会 413 `payload_too_large`。 */
export const ROSTER_MAX_BYTES = 2 * 1024 * 1024;

export interface RosterImportInput {
  classId: string;
  file: Blob;
  fileName?: string;
  mode: RosterImportMode;
  dryRun: boolean;
  signal?: AbortSignal;
}

export async function importClassRoster(input: RosterImportInput): Promise<RosterImportResult> {
  const form = new FormData();
  form.append("file", input.file, input.fileName ?? (input.file instanceof File ? input.file.name : "roster.csv"));
  form.append("mode", input.mode);
  form.append("dryRun", input.dryRun ? "true" : "false");
  return apiFetchJson<RosterImportResult>(`/classes/${encodeURIComponent(input.classId)}/roster/import`, {
    method: "POST",
    body: form,
    idempotent: input.dryRun,
    signal: input.signal,
  });
}

/** 预览（`dryRun=true`）：不落库、不建账号，返回计数、前 50 行预览与全部行错误。 */
export function useRosterDryRun() {
  return useMutation({
    gcTime: 0,
    mutationFn: (input: Omit<RosterImportInput, "dryRun">) => importClassRoster({ ...input, dryRun: true }),
  });
}

/** 真实导入；成功后失效班级缓存。返回值可能含一次性初始密码，调用方负责用完即丢。 */
export function useRosterImport() {
  const queryClient = useQueryClient();
  return useMutation({
    gcTime: 0,
    mutationFn: (input: Omit<RosterImportInput, "dryRun">) => importClassRoster({ ...input, dryRun: false }),
    onSuccess: () => invalidateClasses(queryClient),
  });
}
