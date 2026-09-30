/**
 * `/models` 运营端模型池（docs/plan/14 Wave B · B3，docs/rebuild/14 §2.2，10c）。
 *
 * 卡片列表 + 右侧 `Sheet` 编辑器 + 测试连接 + 设为默认 + 重算历史用量对话框。
 * 只有平台运营会话能进这个页（`nav.ts`），后端逐端点校验；`ByokPage`（校级自带 Key）是另一个页面。
 */
import { useCallback, useMemo, useState } from "react";
import { LoaderCircle, Plus, SlidersHorizontal } from "lucide-react";

import { ConfirmDialog, EmptyState, PageHeader, Sheet, useConfirm, useToast } from "@jianti/ui";
import {
  repricePlatformModelProfile,
  useDeletePlatformModelProfile,
  usePlatformModelPresets,
  usePlatformModelProfiles,
  useSetDefaultPlatformModelProfile,
  useTestPlatformModelProfile,
  useUpdatePlatformModelProfile,
  type ModelPreset,
  type ModelProfile,
} from "@jianti/api-client";

import { describeApiError, describedErrorText } from "./platformErrors";
import { PlatformProfileCard, type CardAction, type CardFeedback } from "./PlatformProfileCard";
import { PlatformProfileEditor } from "./PlatformProfileEditor";
import { RepriceDialog } from "./RepriceDialog";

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

export default function ModelsPage() {
  const confirm = useConfirm();
  const toast = useToast();

  const profilesQuery = usePlatformModelProfiles();
  const presetsQuery = usePlatformModelPresets();
  const setDefault = useSetDefaultPlatformModelProfile();
  const updateProfile = useUpdatePlatformModelProfile();
  const deleteProfile = useDeletePlatformModelProfile();
  const testProfile = useTestPlatformModelProfile();

  const [panel, setPanel] = useState<Panel>({ kind: "idle" });
  const [dirty, setDirty] = useState(false);
  const [notice, setNotice] = useState<Notice | null>(null);
  const [busy, setBusy] = useState<{ id: string; action: CardAction } | null>(null);
  const [feedback, setFeedback] = useState<{ id: string; value: CardFeedback } | null>(null);
  const [pendingDelete, setPendingDelete] = useState<ModelProfile | null>(null);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const [repricing, setRepricing] = useState<ModelProfile | null>(null);

  const profiles = useMemo(() => profilesQuery.data?.items ?? [], [profilesQuery.data]);
  const presets = useMemo(() => presetsQuery.data?.items ?? [], [presetsQuery.data]);
  const presetById = useMemo(() => new Map<string, ModelPreset>(presets.map((preset) => [preset.id, preset])), [presets]);

  const loaded = !profilesQuery.isLoading && !profilesQuery.isError;
  const editorOpen = panel.kind !== "idle";
  const editingProfile = panel.kind === "edit" ? (profiles.find((profile) => profile.id === panel.id) ?? null) : null;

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

  function makeDefault(profile: ModelProfile) {
    setBusy({ id: profile.id, action: "default" });
    setNotice(null);
    setDefault.mutate(profile.id, {
      onSuccess: (saved) => setNotice({ tone: "success", text: `已将「${saved.displayName}」设为默认模型。` }),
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

  return (
    <div className="page-shell model-pool-page">
      <PageHeader
        title="模型池"
        icon={<SlidersHorizontal />}
        summary={
          <span>
            平台统一提供的识题模型：学校未自带 Key 时使用这里的配置，「默认」的配置优先。API Key 加密保存，接口只回传掩码；
            测试连接走真实的看图请求，不占用任何学校的额度。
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

      <section className="pool-section" aria-label="平台模型配置列表">
        {profilesQuery.isLoading && (
          <div className="usage-empty">
            <LoaderCircle className="spin" size={14} /> 正在读取模型池…
          </div>
        )}
        {profilesQuery.isError && (
          <div className="usage-empty pool-list-error">
            <p>模型池读取失败。</p>
            <button className="btn btn-small" type="button" onClick={() => void profilesQuery.refetch()}>
              重试
            </button>
          </div>
        )}
        {loaded && profiles.length === 0 && (
          <EmptyState
            title="平台模型池还是空的"
            description="识题需要至少一条可用的平台配置。点「添加模型」开始。"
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
              onSetDefault={() => makeDefault(profile)}
              onReprice={() => setRepricing(profile)}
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
        title={panel.kind === "create" ? "添加平台模型" : "编辑平台模型"}
        className="model-editor-sheet"
      >
        {panel.kind === "create" && (
          <PlatformProfileEditor
            key="create"
            profile={null}
            {...editorProps}
            onCancel={() => void guardedClose()}
            onSaved={handleSaved}
            onDirtyChange={setDirty}
          />
        )}
        {editingProfile && (
          <PlatformProfileEditor
            key={`edit:${editingProfile.id}`}
            profile={editingProfile}
            {...editorProps}
            onCancel={() => void guardedClose()}
            onSaved={handleSaved}
            onDirtyChange={setDirty}
          />
        )}
      </Sheet>

      <RepriceDialog profile={repricing} onClose={() => setRepricing(null)} run={runReprice} />

      <ConfirmDialog
        open={pendingDelete !== null}
        title="删除这个平台模型？"
        message={
          pendingDelete ? `「${pendingDelete.displayName}」删除后不能恢复，已保存的 API Key 也会一并删除。` : undefined
        }
        note="历史用量会保留，仍可在账单里查看。"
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

// 重算由对话框逐次调用、自己管理演练/应用两步与失败提示，不需要 mutation 的缓存副作用，直接用请求函数。
const runReprice = repricePlatformModelProfile;
