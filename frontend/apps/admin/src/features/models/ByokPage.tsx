/**
 * `/byok` 校级自带 Key（docs/plan/14 Wave C · C3 前端，docs/rebuild/14 §一矩阵「自带 Key：校级」；仅学校管理员）。
 *
 * 学校自己的模型配置（scope 固定 `tenant`，没有个人范围）：卡片列表 + 右侧 `Sheet` 编辑器 + 测试连接 + 启停 + 删除，
 * 以及只有学校管理员能设置的「全校默认模型」（教师上传没有手动选模型时用它；优先于平台模型池）。
 * 走租户端点 `/models*`（不是 `/platform/*`）。API Key 只写不读：表单留空 = 不改，界面只显示服务端给的掩码。
 * 卡片与编辑器复用运营模型池那套（`PlatformProfileCard` / `TenantProfileEditor`），差别只在文案与请求端口。
 */
import { useCallback, useMemo, useState } from "react";
import { LoaderCircle, Plus, KeyRound } from "lucide-react";

import { ConfirmDialog, EmptyState, PageHeader, Sheet, useConfirm, useToast } from "@jianti/ui";
import {
  useDeleteModelProfile,
  useModelPresets,
  useModelProfiles,
  useSetDefaultModelProfile,
  useTestModelProfile,
  useUpdateModelProfile,
  type ModelPreset,
  type ModelProfile,
} from "@jianti/api-client";

import { describeApiError, describedErrorText } from "./platformErrors";
import { PlatformProfileCard, type CardAction, type CardFeedback } from "./PlatformProfileCard";
import { TenantProfileEditor } from "./PlatformProfileEditor";

import "./models.css";

type Panel = { kind: "idle" } | { kind: "create" } | { kind: "edit"; id: string };

interface Notice {
  tone: "success" | "error";
  text: string;
}

function testFeedback(ok: boolean, message: string): CardFeedback {
  return ok
    ? { tone: "success", text: `连接成功${message ? `：${message}` : ""}` }
    : { tone: "error", text: `连接失败${message ? `：${message}` : ""}` };
}

export default function ByokPage() {
  const confirm = useConfirm();
  const toast = useToast();

  const profilesQuery = useModelProfiles();
  const presetsQuery = useModelPresets();
  const setDefault = useSetDefaultModelProfile();
  const updateProfile = useUpdateModelProfile();
  const deleteProfile = useDeleteModelProfile();
  const testProfile = useTestModelProfile();

  const [panel, setPanel] = useState<Panel>({ kind: "idle" });
  const [dirty, setDirty] = useState(false);
  const [notice, setNotice] = useState<Notice | null>(null);
  const [busy, setBusy] = useState<{ id: string; action: CardAction } | null>(null);
  const [feedback, setFeedback] = useState<{ id: string; value: CardFeedback } | null>(null);
  const [pendingDelete, setPendingDelete] = useState<ModelProfile | null>(null);
  const [deleteError, setDeleteError] = useState<string | null>(null);

  const allProfiles = useMemo(() => profilesQuery.data?.items ?? [], [profilesQuery.data]);
  // 本页只管学校自己的配置；平台提供的、教师的个人配置不在这里出现。
  const profiles = useMemo(() => allProfiles.filter((profile) => profile.scope === "tenant"), [allProfiles]);
  const defaultProfileId = profilesQuery.data?.defaultProfileId ?? null;
  const defaultProfile = allProfiles.find((profile) => profile.id === defaultProfileId) ?? null;
  const presets = useMemo(() => presetsQuery.data?.items ?? [], [presetsQuery.data]);
  const presetById = useMemo(() => new Map<string, ModelPreset>(presets.map((preset) => [preset.id, preset])), [presets]);

  const loaded = !profilesQuery.isLoading && !profilesQuery.isError;
  const editorOpen = panel.kind !== "idle";
  const editingProfile = panel.kind === "edit" ? (profiles.find((profile) => profile.id === panel.id) ?? null) : null;

  const logoFor = (profile: ModelProfile) => (profile.presetId ? presetById.get(profile.presetId)?.logo : null) ?? null;

  function runTest(profile: ModelProfile) {
    setBusy({ id: profile.id, action: "test" });
    setFeedback(null);
    testProfile.mutate(profile.id, {
      onSuccess: (result) => setFeedback({ id: profile.id, value: testFeedback(result.ok, result.message) }),
      onError: (error) =>
        setFeedback({ id: profile.id, value: { tone: "error", text: describedErrorText(describeApiError(error)) } }),
      onSettled: () => setBusy(null),
    });
  }

  function toggleEnabled(profile: ModelProfile) {
    setBusy({ id: profile.id, action: "toggle" });
    setNotice(null);
    updateProfile.mutate(
      { id: profile.id, body: { enabled: !profile.enabled } },
      {
        onSuccess: (saved) => setNotice({ tone: "success", text: `已${saved.enabled ? "启用" : "停用"}「${saved.displayName}」` }),
        onError: (error) => setNotice({ tone: "error", text: describedErrorText(describeApiError(error)) }),
        onSettled: () => setBusy(null),
      },
    );
  }

  function changeDefault(profile: ModelProfile | null) {
    setBusy(profile ? { id: profile.id, action: "default" } : null);
    setNotice(null);
    setDefault.mutate(profile?.id ?? null, {
      onSuccess: () =>
        setNotice({ tone: "success", text: profile ? `已将「${profile.displayName}」设为全校默认模型。` : "已取消全校默认模型，之后使用平台默认模型。" }),
      onError: (error) => setNotice({ tone: "error", text: describedErrorText(describeApiError(error)) }),
      onSettled: () => setBusy(null),
    });
  }

  function confirmDelete() {
    const target = pendingDelete;
    if (!target) return;
    setDeleteError(null);
    setBusy({ id: target.id, action: "delete" });
    deleteProfile.mutate(target.id, {
      onSuccess: () => {
        setPendingDelete(null);
        setNotice({ tone: "success", text: `已删除「${target.displayName}」，历史用量会保留。` });
        setPanel((current) => (current.kind === "edit" && current.id === target.id ? { kind: "idle" } : current));
      },
      onError: (error) => setDeleteError(describedErrorText(describeApiError(error))),
      onSettled: () => setBusy(null),
    });
  }

  const cancelDelete = useCallback(() => {
    setPendingDelete(null);
    setDeleteError(null);
  }, []);

  function startCreate() {
    setNotice(null);
    setDirty(false);
    setPanel({ kind: "create" });
  }

  async function guardedClose() {
    if (dirty) {
      const ok = await confirm({
        title: "放弃未保存的修改？",
        message: "关闭后这次填写的内容不会保存。",
        confirmLabel: "放弃修改",
        cancelLabel: "继续编辑",
        tone: "danger",
      });
      if (!ok) return;
    }
    setDirty(false);
    setPanel({ kind: "idle" });
  }

  function handleSaved() {
    setDirty(false);
    setPanel({ kind: "idle" });
    toast({ text: "已保存" });
  }

  const editorProps = {
    presets,
    presetsLoading: presetsQuery.isLoading,
    presetsError: presetsQuery.isError,
    usdToCnyRate: presetsQuery.data?.usdToCnyRate ?? null,
    catalogFetchedAt: presetsQuery.data?.catalogFetchedAt ?? null,
  };

  const defaultIsTenant = defaultProfile?.scope === "tenant";

  return (
    <div className="page-shell model-pool-page byok-page">
      <PageHeader
        title="自带 Key"
        icon={<KeyRound />}
        summary={
          <span>
            学校自己的模型配置，全校教师识题时可以选用。设为「全校默认」的配置优先于平台模型池；没有全校默认时使用平台默认模型。
            API Key 加密保存，接口只回传掩码。
          </span>
        }
        actions={
          <button className="btn btn-primary" type="button" onClick={startCreate}>
            <Plus size={15} /> 添加模型
          </button>
        }
      />

      {notice &&
        (notice.tone === "success" ? (
          <div className="settings-message pool-notice" role="status">
            {notice.text}
          </div>
        ) : (
          <p className="form-error pool-notice" role="alert">
            {notice.text}
          </p>
        ))}

      {loaded && (
        <section className="card byok-default-bar" aria-label="全校默认模型" data-byok-default={defaultProfileId ?? ""}>
          <div>
            <strong>全校默认模型</strong>
            <small>
              {defaultProfile
                ? defaultIsTenant
                  ? `当前：${defaultProfile.displayName}（本校自带）。教师上传时没有手动选择模型，就用它识题。`
                  : `当前：${defaultProfile.displayName}（平台提供）。要改用本校自己的配置，在下面的卡片上点「设为全校默认」。`
                : "还没有设置：教师上传时使用平台默认模型。在下面的卡片上点「设为全校默认」即可指定。"}
            </small>
          </div>
          {defaultIsTenant && (
            <button className="btn btn-small" type="button" disabled={busy !== null} onClick={() => changeDefault(null)}>
              取消全校默认
            </button>
          )}
        </section>
      )}

      <section className="pool-section" aria-label="学校模型配置列表">
        {profilesQuery.isLoading && (
          <div className="usage-empty">
            <LoaderCircle className="spin" size={14} /> 正在读取模型配置…
          </div>
        )}
        {profilesQuery.isError && (
          <div className="usage-empty pool-list-error">
            <p>模型配置读取失败。</p>
            <button className="btn btn-small" type="button" onClick={() => void profilesQuery.refetch()}>
              重试
            </button>
          </div>
        )}
        {loaded && profiles.length === 0 && (
          <EmptyState
            title="学校还没有自带的模型"
            description="添加学校自己的服务商 Key 后，教师识题、出变式都可以选用它，费用记在学校自己的服务商账户上。点「添加模型」开始。"
            action={
              <button className="btn btn-primary" type="button" onClick={startCreate}>
                <Plus size={15} /> 添加模型
              </button>
            }
          />
        )}
        <div className="pool-list">
          {profiles.map((profile) => (
            <PlatformProfileCard
              key={profile.id}
              profile={profile}
              logo={logoFor(profile)}
              editing={editingProfile?.id === profile.id}
              isDefault={profile.id === defaultProfileId}
              defaultLabel="全校默认"
              setDefaultLabel="设为全校默认"
              busyAction={busy?.id === profile.id ? busy.action : null}
              anyBusy={busy !== null}
              feedback={feedback?.id === profile.id ? feedback.value : null}
              onTest={() => runTest(profile)}
              onEdit={() => {
                setNotice(null);
                setDirty(false);
                setPanel({ kind: "edit", id: profile.id });
              }}
              onToggleEnabled={() => toggleEnabled(profile)}
              onSetDefault={() => changeDefault(profile)}
              onDelete={() => {
                setDeleteError(null);
                setPendingDelete(profile);
              }}
            />
          ))}
        </div>
      </section>

      <Sheet
        open={editorOpen}
        onClose={() => void guardedClose()}
        width={560}
        minWidth={480}
        maxWidth={720}
        title={panel.kind === "create" ? "添加自带模型" : "编辑自带模型"}
        className="model-editor-sheet"
      >
        {panel.kind === "create" && (
          <TenantProfileEditor
            key="create"
            profile={null}
            {...editorProps}
            onCancel={() => void guardedClose()}
            onSaved={handleSaved}
            onDirtyChange={setDirty}
          />
        )}
        {editingProfile && (
          <TenantProfileEditor
            key={`edit:${editingProfile.id}`}
            profile={editingProfile}
            {...editorProps}
            onCancel={() => void guardedClose()}
            onSaved={handleSaved}
            onDirtyChange={setDirty}
          />
        )}
      </Sheet>

      <ConfirmDialog
        open={pendingDelete !== null}
        title="删除这个自带模型？"
        message={
          pendingDelete ? `「${pendingDelete.displayName}」删除后不能恢复，已保存的 API Key 也会一并删除。` : undefined
        }
        note={
          pendingDelete && pendingDelete.id === defaultProfileId
            ? "它现在是全校默认模型，删除后教师上传会改用平台默认模型。历史用量会保留。"
            : "历史用量会保留，仍可在「用量与账单」里查看。"
        }
        confirmLabel="删除"
        tone="danger"
        pending={busy?.action === "delete"}
        error={deleteError}
        onConfirm={confirmDelete}
        onCancel={cancelDelete}
      />
    </div>
  );
}
