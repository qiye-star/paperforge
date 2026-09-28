/**
 * 模型配置编辑器（docs/rebuild/10c §3.1）：`profile === null` 是新增向导，否则是编辑表单。
 *
 * 新增：选模板 → 填 Key（Base URL 自动带出，可在「高级设置」里改）→ 获取模型列表 → 选模型 →
 * 名称/超时/价格 → 保存。后面几节在选好服务商之后才出现。
 * 编辑：同一张表单预填；Key 留空 = 不改。「获取模型列表」在没填新 Key 时走已保存的 Key
 * （`POST /models/{id}/discover`，它只认已保存的 Base URL，所以改了地址就得先填 Key 或先保存）。
 *
 * API Key 只活在这个组件的 state 里：不进 query key、不打日志，保存成功后立即清掉。
 */
import { useEffect, useId, useReducer, useRef, useState, type FormEvent } from "react";
import { LoaderCircle, Plus, RefreshCw, Save, ShieldCheck, X } from "lucide-react";

import { Select } from "@jianti/ui";
import {
  useCreateModelProfile,
  useDiscoverModels,
  useDiscoverStoredModels,
  useUpdateModelProfile,
  type DiscoverModelsResult,
  type ModelPreset,
  type ModelProfile,
  type ModelProtocol,
} from "@jianti/api-client";

import { describeApiError, describedErrorText, type DescribedError } from "../shared/errorMessages";
import { PROTOCOL_LABELS, PROTOCOL_OPTIONS, TIMEOUT_MAX_SECONDS, TIMEOUT_MIN_SECONDS } from "../shared/format";
import {
  buildCreatePayload,
  buildUpdatePayload,
  createInitialState,
  editorReducer,
  stateFromProfile,
  type EditorErrors,
  type EditorScope,
} from "./editorState";
import { ModelPicker } from "./ModelPicker";
import { PriceFields } from "./PriceFields";
import { ProviderAvatar } from "./ProviderAvatar";
import { TemplatePicker } from "./TemplatePicker";

const SCOPE_LABELS: Readonly<Record<EditorScope, string>> = {
  tenant: "本校共享（全校教师可用）",
  personal: "仅我自己",
};

export interface ProfileEditorProps {
  profile: ModelProfile | null;
  presets: readonly ModelPreset[];
  presetsLoading: boolean;
  presetsError: boolean;
  usdToCnyRate: number | null;
  catalogFetchedAt: string | null;
  /** 当前角色可选的使用范围；第一项是默认值。教师恒为 `["personal"]`。 */
  scopeOptions: readonly EditorScope[];
  onCancel?: () => void;
  onSaved: (profile: ModelProfile, mode: "create" | "edit") => void;
  /** 有未保存改动时通知外层（外层的 Sheet 关闭前据此决定要不要先问一句）。 */
  onDirtyChange?: (dirty: boolean) => void;
}

export function ProfileEditor({
  profile,
  presets,
  presetsLoading,
  presetsError,
  usdToCnyRate,
  catalogFetchedAt,
  scopeOptions,
  onCancel,
  onSaved,
  onDirtyChange,
}: ProfileEditorProps) {
  const isEdit = profile !== null;
  const [state, dispatch] = useReducer(editorReducer, null, () =>
    profile
      ? stateFromProfile(profile, presets.find((preset) => preset.id === profile.presetId) ?? null)
      : createInitialState(scopeOptions[0] ?? "personal"),
  );
  const initialStateRef = useRef(state);
  useEffect(() => {
    onDirtyChange?.(JSON.stringify(state) !== JSON.stringify(initialStateRef.current));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [state]);
  const [fieldErrors, setFieldErrors] = useState<EditorErrors>({});
  const [formError, setFormError] = useState<DescribedError | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [discovery, setDiscovery] = useState<DiscoverModelsResult | null>(null);
  const [discoveryError, setDiscoveryError] = useState<string | null>(null);
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [pickerOpen, setPickerOpen] = useState(true);
  const headingId = useId();

  const discover = useDiscoverModels();
  const discoverStored = useDiscoverStoredModels();
  const create = useCreateModelProfile();
  const update = useUpdateModelProfile();

  const preset = presets.find((item) => item.id === state.presetId) ?? null;
  const needsKeyInput = isEdit ? (preset?.requiresApiKey ?? true) : state.requiresApiKey;
  const showDetails = isEdit || state.presetId !== null;
  const discovering = discover.isPending || discoverStored.isPending;
  const saving = create.isPending || update.isPending;

  function clearFieldError(...fields: (keyof EditorErrors)[]) {
    setFieldErrors((current) => {
      if (!fields.some((field) => current[field])) return current;
      const next = { ...current };
      for (const field of fields) delete next[field];
      return next;
    });
  }

  function applyServerError(error: unknown, fallback: (described: DescribedError) => void) {
    const described = describeApiError(error);
    const field = described.field;
    if (field) {
      setFieldErrors((current) => ({ ...current, [field]: described.message }));
      if (field === "baseUrl") setAdvancedOpen(true);
      return;
    }
    fallback(described);
  }

  function choosePreset(next: ModelPreset) {
    dispatch({ type: "choosePreset", preset: next });
    setPickerOpen(false);
    setDiscovery(null);
    setDiscoveryError(null);
    setFieldErrors({});
    setFormError(null);
    // 「自定义」没有预填地址，Base URL 必须让老师看见。
    setAdvancedOpen(next.baseUrl === "");
  }

  function handleDiscover() {
    setDiscoveryError(null);
    clearFieldError("baseUrl", "apiKey");
    const baseUrl = state.baseUrl.trim();
    const apiKey = state.apiKey.trim();
    if (!baseUrl) {
      setFieldErrors((current) => ({ ...current, baseUrl: "请先填写 Base URL" }));
      setAdvancedOpen(true);
      return;
    }
    const callbacks = {
      onSuccess: (result: DiscoverModelsResult) => setDiscovery(result),
      onError: (error: unknown) =>
        applyServerError(error, (described) => setDiscoveryError(describedErrorText(described))),
    };
    if (profile && !apiKey) {
      if (baseUrl !== profile.baseUrl) {
        setDiscoveryError("你改了 Base URL：请先填写这个地址对应的 API Key，或先保存修改，再获取模型列表。");
        return;
      }
      discoverStored.mutate(profile.id, callbacks);
      return;
    }
    if (!profile && needsKeyInput && !apiKey) {
      setFieldErrors((current) => ({ ...current, apiKey: "请先填写 API Key" }));
      return;
    }
    discover.mutate(
      { presetId: state.presetId, provider: state.provider, baseUrl, apiKey: apiKey || null },
      callbacks,
    );
  }

  function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setFormError(null);
    setNotice(null);
    const onError = (error: unknown) => applyServerError(error, setFormError);

    if (!profile) {
      const built = buildCreatePayload(state);
      if (!built.ok) {
        setFieldErrors(built.errors);
        if (built.errors.baseUrl) setAdvancedOpen(true);
        return;
      }
      setFieldErrors({});
      create.mutate(built.payload, {
        onSuccess: (saved) => {
          dispatch({ type: "clearApiKey" });
          onSaved(saved, "create");
        },
        onError,
      });
      return;
    }

    const built = buildUpdatePayload(state, profile);
    if (!built.ok) {
      setFieldErrors(built.errors);
      if (built.errors.baseUrl) setAdvancedOpen(true);
      return;
    }
    setFieldErrors({});
    if (Object.keys(built.payload).length === 0) {
      setNotice("没有需要保存的修改。");
      return;
    }
    update.mutate(
      { id: profile.id, body: built.payload },
      {
        onSuccess: (saved) => {
          dispatch({ type: "clearApiKey" });
          onSaved(saved, "edit");
        },
        onError,
      },
    );
  }

  const showScope = !isEdit && scopeOptions.length > 1;

  return (
    <form
      id="model-editor"
      className="card model-editor model-wizard"
      aria-labelledby={headingId}
      noValidate
      onSubmit={handleSubmit}
    >
      <div className="model-editor-head">
        <div>
          <h3 id={headingId}>{profile ? `编辑 ${profile.displayName}` : "添加模型"}</h3>
          <p>
            {profile
              ? "API Key 留空则保持原密钥；修改连接信息后建议重新测试连接。"
              : "选服务商 → 填 API Key → 获取模型列表 → 选模型 → 保存。"}
          </p>
        </div>
        {onCancel && (
          <button className="icon-button" type="button" aria-label={profile ? "取消编辑" : "取消添加"} onClick={onCancel}>
            <X size={16} />
          </button>
        )}
      </div>

      {!isEdit && (
        <section className="model-wizard-section" aria-label="选择服务商">
          <h4 className="model-wizard-step">
            <b>1</b>选择服务商
          </h4>
          {presetsLoading ? (
            <p className="field-hint">正在读取服务商模板…</p>
          ) : presetsError ? (
            <p className="form-error">服务商模板读取失败，请刷新页面重试。</p>
          ) : preset && !pickerOpen ? (
            <div className="model-selected-preset">
              <ProviderAvatar logo={preset.logo} name={preset.name} size={30} />
              <div>
                <strong>{preset.name}</strong>
                {preset.note && <small>{preset.note}</small>}
              </div>
              <button className="btn btn-small btn-ghost" type="button" onClick={() => setPickerOpen(true)}>
                更换
              </button>
            </div>
          ) : (
            <TemplatePicker
              presets={presets}
              selectedId={state.presetId}
              catalogFetchedAt={catalogFetchedAt}
              onSelect={choosePreset}
            />
          )}
        </section>
      )}

      {isEdit && (
        <div className="model-selected-preset">
          <ProviderAvatar logo={preset?.logo ?? null} name={preset?.name ?? state.displayName} size={30} />
          <div>
            <strong>{preset?.name ?? "自定义地址"}</strong>
            <small>{PROTOCOL_LABELS[state.provider]}</small>
          </div>
        </div>
      )}

      {showDetails && (
        <>
          <section className="model-wizard-section" aria-label="连接信息">
            <h4 className="model-wizard-step">
              <b>{isEdit ? 1 : 2}</b>连接信息
            </h4>
            <div className="model-editor-fields">
              {needsKeyInput ? (
                <label className="wide">
                  <span>
                    API Key
                    {isEdit && <small>留空则保持原密钥</small>}
                  </span>
                  <input
                    type="password"
                    name="apiKey"
                    autoComplete="new-password"
                    spellCheck={false}
                    value={state.apiKey}
                    placeholder={isEdit ? `当前 ${profile?.apiKeyMask ?? "已保存"}` : "填写服务商提供的 API Key"}
                    aria-invalid={fieldErrors.apiKey ? true : undefined}
                    onChange={(event) => {
                      dispatch({ type: "setApiKey", value: event.target.value });
                      clearFieldError("apiKey");
                    }}
                  />
                  {fieldErrors.apiKey && <small className="field-error">{fieldErrors.apiKey}</small>}
                </label>
              ) : (
                <p className="field-hint wide">本机服务不需要 API Key。</p>
              )}
              {preset?.apiKeyUrl && needsKeyInput && (
                <a className="model-key-link wide" href={preset.apiKeyUrl} target="_blank" rel="noreferrer">
                  去 {preset.name} 获取 API Key ↗
                </a>
              )}
            </div>

            <details
              className="model-advanced"
              open={advancedOpen}
              onToggle={(event) => setAdvancedOpen(event.currentTarget.open)}
            >
              <summary>高级设置（Base URL 与接口协议）</summary>
              <div className="model-editor-fields">
                <label className="wide">
                  <span>Base URL</span>
                  <input
                    type="url"
                    name="baseUrl"
                    value={state.baseUrl}
                    placeholder="https://api.example.com/v1"
                    autoComplete="off"
                    spellCheck={false}
                    aria-invalid={fieldErrors.baseUrl ? true : undefined}
                    onChange={(event) => {
                      dispatch({ type: "setBaseUrl", value: event.target.value });
                      clearFieldError("baseUrl");
                    }}
                  />
                  {fieldErrors.baseUrl && <small className="field-error">{fieldErrors.baseUrl}</small>}
                </label>
                <div className="model-select-field wide">
                  <span id={`${headingId}-provider`}>接口协议</span>
                  <Select
                    variant="field"
                    name="provider"
                    labelledBy={`${headingId}-provider`}
                    value={state.provider}
                    options={PROTOCOL_OPTIONS.map((protocol) => ({ value: protocol, label: PROTOCOL_LABELS[protocol] }))}
                    onChange={(value) => dispatch({ type: "setProvider", value: value as ModelProtocol })}
                  />
                </div>
              </div>
            </details>

            <div className="model-discover-row">
              <button className="btn" type="button" disabled={discovering} onClick={handleDiscover}>
                {discovering ? <LoaderCircle className="spin" size={14} /> : <RefreshCw size={14} />}
                获取模型列表
              </button>
              {isEdit && needsKeyInput && !state.apiKey.trim() && <small>将使用已保存的 API Key</small>}
            </div>
            {discoveryError && (
              <p className="form-error" role="alert">
                {discoveryError}
              </p>
            )}
          </section>

          <section className="model-wizard-section" aria-label="选择模型">
            <h4 className="model-wizard-step">
              <b>{isEdit ? 2 : 3}</b>选择模型
            </h4>
            <ModelPicker
              result={discovery}
              modelId={state.model}
              modelIdError={fieldErrors.model}
              onSelect={(model) => {
                dispatch({ type: "selectModel", model });
                clearFieldError("model");
              }}
              onModelIdChange={(value) => {
                dispatch({ type: "setModelId", value });
                clearFieldError("model");
              }}
            />
          </section>

          <section className="model-wizard-section" aria-label="名称与设置">
            <h4 className="model-wizard-step">
              <b>{isEdit ? 3 : 4}</b>名称与设置
            </h4>
            <div className="model-editor-fields">
              <label className="wide">
                <span>显示名称</span>
                <input
                  name="displayName"
                  value={state.displayName}
                  maxLength={200}
                  placeholder="例如：我的识题模型"
                  aria-invalid={fieldErrors.displayName ? true : undefined}
                  onChange={(event) => {
                    dispatch({ type: "setDisplayName", value: event.target.value });
                    clearFieldError("displayName");
                  }}
                />
                {fieldErrors.displayName && <small className="field-error">{fieldErrors.displayName}</small>}
              </label>
              <label>
                <span>
                  超时（秒）<small>建议 60–180 秒</small>
                </span>
                <input
                  type="number"
                  name="timeoutSeconds"
                  min={TIMEOUT_MIN_SECONDS}
                  max={TIMEOUT_MAX_SECONDS}
                  step={1}
                  inputMode="numeric"
                  value={state.timeoutSeconds}
                  aria-invalid={fieldErrors.timeoutSeconds ? true : undefined}
                  onChange={(event) => {
                    dispatch({ type: "setTimeout", value: event.target.value });
                    clearFieldError("timeoutSeconds");
                  }}
                />
                {fieldErrors.timeoutSeconds && <small className="field-error">{fieldErrors.timeoutSeconds}</small>}
              </label>
              {showScope && (
                <div className="model-select-field">
                  <span id={`${headingId}-scope`}>使用范围</span>
                  <Select
                    variant="field"
                    name="scope"
                    labelledBy={`${headingId}-scope`}
                    value={state.scope}
                    options={scopeOptions.map((scope) => ({ value: scope, label: SCOPE_LABELS[scope] }))}
                    onChange={(value) => dispatch({ type: "setScope", value: value as EditorScope })}
                  />
                </div>
              )}
              <label className="model-check wide">
                <input
                  type="checkbox"
                  name="isMultimodal"
                  checked={state.isMultimodal}
                  onChange={(event) => dispatch({ type: "setMultimodal", value: event.target.checked })}
                />
                <span>支持看图（识题必需）</span>
              </label>
              {state.selectedVision === null && (
                <p className="field-hint wide">模型目录里查不到这个模型能否看图，请按服务商文档自行确认。</p>
              )}
              {!state.isMultimodal && (
                <p className="field-hint warn wide">不支持看图的模型不能用于识题。</p>
              )}
            </div>
            <PriceFields
              values={state.prices}
              errors={fieldErrors}
              referencePrices={state.referencePrices}
              usdToCnyRate={discovery?.usdToCnyRate ?? usdToCnyRate}
              onChange={(field, value) => {
                dispatch({ type: "setPrice", field, value });
                clearFieldError(field);
              }}
              onUseReference={(field) => {
                dispatch({ type: "useReferencePrice", field });
                clearFieldError(field);
              }}
            />
          </section>

          <p className="security-note">
            <ShieldCheck size={14} />
            API Key 使用 AES-GCM 加密保存，接口只回传掩码、不回传明文。参考价仅用于估算费用，实际账单以服务商为准。
          </p>
          {formError && (
            <p className="form-error" role="alert">
              {describedErrorText(formError)}
            </p>
          )}
          {notice && <p className="field-hint">{notice}</p>}
          <button className="btn btn-primary model-save" type="submit" disabled={saving}>
            {saving ? <LoaderCircle className="spin" size={15} /> : isEdit ? <Save size={15} /> : <Plus size={15} />}
            {isEdit ? "保存修改" : "保存"}
          </button>
        </>
      )}
    </form>
  );
}
