/**
 * `/settings/models` 模型配置页（docs/rebuild/10c §3.1，09c §9.2）。
 *
 * 左边是配置卡片列表（两列铺满），「添加模型」「编辑」在右侧 `Sheet` 里打开 `ProfileEditor`。
 * 角色（`useActiveTenantRole`）只决定**显示**：学校管理员多一个「全校默认模型」和「使用范围」；
 * 权限的权威判断在服务端，越权照样按错误码提示。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { BarChart3, LoaderCircle, Plus, SlidersHorizontal } from "lucide-react";
import { Link } from "react-router";

import { ConfirmDialog, PageHeader, Sheet, useConfirm, useToast } from "@jianti/ui";
import {
  useActiveTenantRole,
  useDeleteModelProfile,
  useModelPresets,
  useModelProfiles,
  useSetDefaultModelProfile,
  useTestModelProfile,
  useUpdateModelProfile,
  type ModelPreset,
  type ModelProfile,
} from "@jianti/api-client";

import { describeApiError, describedErrorText } from "../shared/errorMessages";
import { DefaultModelSelect } from "./DefaultModelSelect";
import type { EditorScope } from "./editorState";
import { ProfileCard, type CardAction, type CardFeedback } from "./ProfileCard";
import { ProfileEditor } from "./ProfileEditor";

import "./models.css";

type Panel = { kind: "idle" } | { kind: "create" } | { kind: "edit"; id: string };

interface Notice {
  tone: "success" | "error";
  text: string;
}

const TEACHER_SCOPES: readonly EditorScope[] = ["personal"];
const ADMIN_SCOPES: readonly EditorScope[] = ["tenant", "personal"];

function testFeedback(ok: boolean, message: string): CardFeedback {
  return ok
    ? { tone: "success", text: `连接成功${message ? `：${message}` : ""}` }
    : { tone: "error", text: `连接失败${message ? `：${message}` : ""}` };
}

export function ModelSettingsPage() {
  const role = useActiveTenantRole();
  const isSchoolAdmin = role === "school_admin";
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

  const profiles = useMemo(() => profilesQuery.data?.items ?? [], [profilesQuery.data]);
  const defaultProfileId = profilesQuery.data?.defaultProfileId ?? null;
  const presets = useMemo(() => presetsQuery.data?.items ?? [], [presetsQuery.data]);
  const presetById = useMemo(() => new Map<string, ModelPreset>(presets.map((preset) => [preset.id, preset])), [presets]);

  const loaded = !profilesQuery.isLoading && !profilesQuery.isError;
  // 一条配置都没有时直接展开新增向导，不让老师先找按钮——但只在刚进页面这一次自动展开：老师主动
  // 关掉（放弃）之后，或者保存成功后配置列表还没刷新回来之前，都不能又把 Sheet 弹回来。
  const autoOpenedRef = useRef(false);
  useEffect(() => {
    if (!autoOpenedRef.current && loaded && profiles.length === 0) {
      autoOpenedRef.current = true;
      setPanel({ kind: "create" });
    }
  }, [loaded, profiles.length]);
  const editorOpen = panel.kind !== "idle";
  const editingProfile =
    panel.kind === "edit" ? (profiles.find((profile) => profile.id === panel.id) ?? null) : null;

  const logoFor = (profile: ModelProfile) =>
    (profile.presetId ? presetById.get(profile.presetId)?.logo : null) ?? null;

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
        onSuccess: (saved) =>
          setNotice({ tone: "success", text: `已${saved.enabled ? "启用" : "停用"}「${saved.displayName}」` }),
        onError: (error) => setNotice({ tone: "error", text: describedErrorText(describeApiError(error)) }),
        onSettled: () => setBusy(null),
      },
    );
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

  function changeDefault(profileId: string | null) {
    setNotice(null);
    setDefault.mutate(profileId, {
      onSuccess: () =>
        setNotice({ tone: "success", text: profileId ? "全校默认模型已更新。" : "已取消全校默认模型。" }),
      onError: (error) => setNotice({ tone: "error", text: describedErrorText(describeApiError(error)) }),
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

  const presetsProps = {
    presets,
    presetsLoading: presetsQuery.isLoading,
    presetsError: presetsQuery.isError,
    usdToCnyRate: presetsQuery.data?.usdToCnyRate ?? null,
    catalogFetchedAt: presetsQuery.data?.catalogFetchedAt ?? null,
    scopeOptions: isSchoolAdmin ? ADMIN_SCOPES : TEACHER_SCOPES,
  };

  return (
    <div className="page-shell model-settings-page">
      <PageHeader
        className="model-settings-header"
        title="模型配置"
        icon={<SlidersHorizontal />}
        summary={
          <span>
            从主流服务商模板添加识题模型：填 API Key、一键获取模型列表、选中即可使用。API Key 加密保存，接口只回传掩码；
            价格按每百万 Token 填写，全部选填。
          </span>
        }
        actions={
          <>
            <button className="btn btn-primary" type="button" onClick={startCreate}>
              <Plus size={15} /> 添加模型
            </button>
            <Link className="btn" to="/settings/usage">
              <BarChart3 size={15} /> 查看用量
            </Link>
          </>
        }
      />

      {notice &&
        (notice.tone === "success" ? (
          <div className="settings-message" role="status">
            {notice.text}
          </div>
        ) : (
          <p className="form-error model-page-error" role="alert">
            {notice.text}
          </p>
        ))}

      {loaded && (
        <DefaultModelSelect
          profiles={profiles}
          defaultProfileId={defaultProfileId}
          canEdit={isSchoolAdmin}
          pending={setDefault.isPending}
          onChange={changeDefault}
        />
      )}

      <section className="model-manager model-manager-page" aria-label="模型配置列表">
        <div className="model-manager-grid">
          <div className="profile-list model-profile-list">
            {profilesQuery.isLoading && (
              <div className="usage-empty">
                <LoaderCircle className="spin" size={14} /> 正在读取模型配置…
              </div>
            )}
            {profilesQuery.isError && (
              <div className="usage-empty model-list-error">
                <p>模型配置读取失败。</p>
                <button className="btn btn-small" type="button" onClick={() => void profilesQuery.refetch()}>
                  重试
                </button>
              </div>
            )}
            {loaded && profiles.length === 0 && (
              <div className="usage-empty">还没有模型配置。点上方「添加模型」开始添加，识题需要至少一条可用的配置。</div>
            )}
            {profiles.map((profile) => (
              <ProfileCard
                key={profile.id}
                profile={profile}
                logo={logoFor(profile)}
                isDefault={profile.id === defaultProfileId}
                editing={editingProfile?.id === profile.id}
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
                onDelete={() => {
                  setDeleteError(null);
                  setPendingDelete(profile);
                }}
              />
            ))}
          </div>
        </div>
      </section>

      <Sheet
        open={editorOpen}
        onClose={() => void guardedClose()}
        width={560}
        minWidth={480}
        maxWidth={720}
        title={panel.kind === "create" ? "添加模型" : "编辑模型"}
        className="model-editor-sheet"
      >
        {panel.kind === "create" && (
          <ProfileEditor
            key="create"
            profile={null}
            {...presetsProps}
            onCancel={() => void guardedClose()}
            onSaved={handleSaved}
            onDirtyChange={setDirty}
          />
        )}
        {editingProfile && (
          <ProfileEditor
            key={`edit:${editingProfile.id}`}
            profile={editingProfile}
            {...presetsProps}
            onCancel={() => void guardedClose()}
            onSaved={handleSaved}
            onDirtyChange={setDirty}
          />
        )}
      </Sheet>

      <ConfirmDialog
        open={pendingDelete !== null}
        title="删除这个模型配置？"
        message={pendingDelete ? `「${pendingDelete.displayName}」删除后不能恢复，已保存的 API Key 也会一并删除。` : undefined}
        note="历史用量会保留，仍可在「用量与费用」里查看。"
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
