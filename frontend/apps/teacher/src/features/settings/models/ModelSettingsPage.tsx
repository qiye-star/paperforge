/**
 * `/settings/models` 模型配置页（docs/rebuild/10c §3.1）。
 *
 * 左边是配置卡片列表，右边是编辑面板（新增向导 / 编辑表单 / 保存成功后的「立即测试连接」）。
 * 角色（`useActiveTenantRole`）只决定**显示**：学校管理员多一个「全校默认模型」和「使用范围」；
 * 权限的权威判断在服务端，越权照样按错误码提示。
 */
import { useCallback, useMemo, useState } from "react";
import { BarChart3, CheckCircle2, KeyRound, LoaderCircle, Plus, Wifi } from "lucide-react";
import { Link } from "react-router";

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

import { ConfirmDialog } from "../shared/ConfirmDialog";
import { describeApiError, describedErrorText } from "../shared/errorMessages";
import { DefaultModelSelect } from "./DefaultModelSelect";
import type { EditorScope } from "./editorState";
import { ProfileCard, type CardAction, type CardFeedback } from "./ProfileCard";
import { ProfileEditor } from "./ProfileEditor";

import "./models.css";

type Panel =
  | { kind: "idle" }
  | { kind: "create" }
  | { kind: "edit"; id: string }
  | { kind: "saved"; profile: ModelProfile };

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

  const profilesQuery = useModelProfiles();
  const presetsQuery = useModelPresets();
  const setDefault = useSetDefaultModelProfile();
  const updateProfile = useUpdateModelProfile();
  const deleteProfile = useDeleteModelProfile();
  const testProfile = useTestModelProfile();

  const [panel, setPanel] = useState<Panel>({ kind: "idle" });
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
  // 一条配置都没有时直接展开新增向导，不让老师先找按钮。
  const effectivePanel: Panel = panel.kind === "idle" && loaded && profiles.length === 0 ? { kind: "create" } : panel;
  const editingProfile =
    effectivePanel.kind === "edit" ? (profiles.find((profile) => profile.id === effectivePanel.id) ?? null) : null;
  // 刚建好的配置在列表重取回来之前也要能「立即测试」，所以兜底用创建接口的返回值。
  const savedProfile =
    effectivePanel.kind === "saved"
      ? (profiles.find((profile) => profile.id === effectivePanel.profile.id) ?? effectivePanel.profile)
      : null;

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
        setPanel((current) =>
          (current.kind === "edit" && current.id === target.id) ||
          (current.kind === "saved" && current.profile.id === target.id)
            ? { kind: "idle" }
            : current,
        );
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
    setPanel({ kind: "create" });
  }

  function handleSaved(profile: ModelProfile, mode: "create" | "edit") {
    if (mode === "create") {
      setFeedback(null);
      setPanel({ kind: "saved", profile });
      return;
    }
    setNotice({ tone: "success", text: `已保存「${profile.displayName}」的修改。` });
    setPanel({ kind: "idle" });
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
      <header className="page-header model-settings-header">
        <div>
          <span className="eyebrow">
            <KeyRound size={14} /> 模型连接与安全
          </span>
          <h1>模型配置</h1>
          <p>
            从主流服务商模板添加识题模型：填 API Key、一键获取模型列表、选中即可使用。API Key 加密保存，接口只回传掩码；
            价格按每百万 Token 填写，全部选填。
          </p>
        </div>
        <div className="model-page-actions">
          <button className="btn btn-primary" type="button" onClick={startCreate}>
            <Plus size={15} /> 添加模型
          </button>
          <Link className="btn" to="/settings/usage">
            <BarChart3 size={15} /> 查看用量
          </Link>
        </div>
      </header>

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

      <section className="model-manager model-manager-page" aria-label="模型配置列表和编辑器">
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
              <div className="usage-empty">还没有模型配置。在右侧选一个服务商开始添加，识题需要至少一条可用的配置。</div>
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

          <div className="model-editor-column">
            {effectivePanel.kind === "create" && (
              <ProfileEditor
                key="create"
                profile={null}
                {...presetsProps}
                onCancel={profiles.length > 0 ? () => setPanel({ kind: "idle" }) : undefined}
                onSaved={handleSaved}
              />
            )}
            {editingProfile && (
              <ProfileEditor
                key={`edit:${editingProfile.id}`}
                profile={editingProfile}
                {...presetsProps}
                onCancel={() => setPanel({ kind: "idle" })}
                onSaved={handleSaved}
              />
            )}
            {savedProfile && (
              <SavedPanel
                profile={savedProfile}
                testing={busy !== null && busy.id === savedProfile.id && busy.action === "test"}
                feedback={feedback?.id === savedProfile.id ? feedback.value : null}
                onTest={() => runTest(savedProfile)}
                onAddAnother={startCreate}
                onDone={() => setPanel({ kind: "idle" })}
              />
            )}
            {(effectivePanel.kind === "idle" || (effectivePanel.kind === "edit" && !editingProfile)) && (
              <div className="card model-editor model-idle-panel">
                <h3>添加或编辑模型</h3>
                <p>点左侧卡片上的「编辑」修改一条配置，或添加一个新的识题模型。</p>
                <button className="btn btn-primary" type="button" onClick={startCreate}>
                  <Plus size={15} /> 添加模型
                </button>
              </div>
            )}
          </div>
        </div>
      </section>

      <ConfirmDialog
        open={pendingDelete !== null}
        title="删除这个模型配置？"
        description={pendingDelete ? <p>「{pendingDelete.displayName}」删除后不能恢复，已保存的 API Key 也会一并删除。</p> : null}
        note="历史用量会保留，仍可在「模型用量」里查看。"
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

function SavedPanel({
  profile,
  testing,
  feedback,
  onTest,
  onAddAnother,
  onDone,
}: {
  profile: ModelProfile;
  testing: boolean;
  feedback: CardFeedback | null;
  onTest: () => void;
  onAddAnother: () => void;
  onDone: () => void;
}) {
  return (
    <div className="card model-editor model-saved-panel" role="status">
      <div className="model-saved-head">
        <CheckCircle2 size={22} />
        <div>
          <h3>已加密保存</h3>
          <p>「{profile.displayName}」已可在上传工作台的「识题模型」里选择。</p>
        </div>
      </div>
      <button className="btn btn-primary" type="button" disabled={testing || !profile.enabled} onClick={onTest}>
        {testing ? <LoaderCircle className="spin" size={15} /> : <Wifi size={15} />}
        立即测试连接
      </button>
      <p className="field-hint">会发送一张小图，产生极少费用。</p>
      {feedback && <p className={`model-card-feedback ${feedback.tone}`}>{feedback.text}</p>}
      <div className="model-saved-actions">
        <button className="btn" type="button" onClick={onAddAnother}>
          <Plus size={14} /> 再添加一个
        </button>
        <button className="btn btn-ghost" type="button" onClick={onDone}>
          完成
        </button>
      </div>
    </div>
  );
}
