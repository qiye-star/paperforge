/**
 * 模型编辑器的请求端口：同一个表单既服务运营的平台模型池（`/platform/*`），也服务学校管理员的校级自带 Key（`/models*`，
 * scope 固定 `tenant`）。两个端口各是一个钩子，由各自的外壳组件调用（只挂载用到的那一套请求）。
 *
 * API Key 只经过这里发出去，不进 query key、不缓存（discover 是 `gcTime: 0` 的 mutation）。
 */
import {
  useCreateModelProfile,
  useCreatePlatformModelProfile,
  useDiscoverModels,
  useDiscoverPlatformModels,
  useDiscoverStoredModels,
  useUpdateModelProfile,
  useUpdatePlatformModelProfile,
  type DiscoverModelsResult,
  type ModelProfile,
  type ModelProfileUpdate,
  type ModelProtocol,
  type PlatformModelProfileCreate,
} from "@jianti/api-client";

export type EditorScope = "platform" | "tenant";

interface Callbacks<T> {
  onSuccess?: (result: T) => void;
  onError?: (error: unknown) => void;
}

export interface DiscoverWithKey {
  presetId: string | null;
  provider: ModelProtocol;
  baseUrl: string;
  apiKey: string | null;
}

export interface EditorApi {
  discovering: boolean;
  saving: boolean;
  discoverStored: (profileId: string, callbacks: Callbacks<DiscoverModelsResult>) => void;
  discoverWithKey: (body: DiscoverWithKey, callbacks: Callbacks<DiscoverModelsResult>) => void;
  create: (payload: PlatformModelProfileCreate, callbacks: Callbacks<ModelProfile>) => void;
  update: (id: string, body: ModelProfileUpdate, callbacks: Callbacks<ModelProfile>) => void;
}

export function usePlatformEditorApi(): EditorApi {
  const create = useCreatePlatformModelProfile();
  const update = useUpdatePlatformModelProfile();
  const discover = useDiscoverPlatformModels();
  return {
    discovering: discover.isPending,
    saving: create.isPending || update.isPending,
    discoverStored: (profileId, callbacks) => discover.mutate({ profileId }, callbacks),
    discoverWithKey: (body, callbacks) => discover.mutate(body, callbacks),
    create: (payload, callbacks) => create.mutate(payload, callbacks),
    update: (id, body, callbacks) => update.mutate({ id, body }, callbacks),
  };
}

/** 校级自带 Key：创建时 scope 固定为 `tenant`（学校管理员没有「个人」入口）。 */
export function useTenantEditorApi(): EditorApi {
  const create = useCreateModelProfile();
  const update = useUpdateModelProfile();
  const discover = useDiscoverModels();
  const discoverStored = useDiscoverStoredModels();
  return {
    discovering: discover.isPending || discoverStored.isPending,
    saving: create.isPending || update.isPending,
    discoverStored: (profileId, callbacks) => discoverStored.mutate(profileId, callbacks),
    discoverWithKey: (body, callbacks) => discover.mutate(body, callbacks),
    create: (payload, callbacks) => create.mutate({ ...payload, scope: "tenant" }, callbacks),
    update: (id, body, callbacks) => update.mutate({ id, body }, callbacks),
  };
}
