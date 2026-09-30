import { useMemo, useState } from "react";

import { useUpsertTenantQuota, usePlatformTenantOptions, type PlatformQuota, type QuotaPeriod } from "@jianti/api-client";
import { SegmentedControl, Select, Sheet, useToast, type SelectOption } from "@jianti/ui";

import {
  emptyQuotaForm,
  formFromQuota,
  ON_EXCEED_LABELS,
  PERIOD_LABELS,
  QUOTA_METRICS,
  quotaSaveErrorMessage,
  validateQuotaForm,
  type LimitKey,
  type QuotaFormErrors,
  type QuotaFormState,
} from "./quotaLogic";

export type QuotaSheetTarget = { mode: "new" } | { mode: "edit"; quota: PlatformQuota };

export interface QuotaSheetProps {
  /** null = 关闭。 */
  target: QuotaSheetTarget | null;
  onClose: () => void;
}

const PERIOD_OPTIONS = (Object.keys(PERIOD_LABELS) as QuotaPeriod[]).map((value) => ({ value, label: PERIOD_LABELS[value] }));
const ON_EXCEED_OPTIONS = (["block", "warn"] as const).map((value) => ({ value, label: ON_EXCEED_LABELS[value] }));

function SheetForm({ target, onClose }: { target: QuotaSheetTarget; onClose: () => void }) {
  const editing = target.mode === "edit";
  const toast = useToast();
  const save = useUpsertTenantQuota();
  const tenants = usePlatformTenantOptions(!editing);
  const [tenantId, setTenantId] = useState<string | null>(editing ? target.quota.tenantId : null);
  const [form, setForm] = useState<QuotaFormState>(() => (editing ? formFromQuota(target.quota) : emptyQuotaForm()));
  const [errors, setErrors] = useState<QuotaFormErrors>({});
  const [serverError, setServerError] = useState<string | null>(null);
  const [missingTenant, setMissingTenant] = useState(false);

  const tenantOptions = useMemo<SelectOption[]>(
    () => (tenants.data ?? []).map((tenant) => ({ value: tenant.id, label: tenant.name })),
    [tenants.data],
  );
  const tenantName = editing ? target.quota.tenantName : (tenants.data ?? []).find((tenant) => tenant.id === tenantId)?.name;

  function setLimit(key: LimitKey, value: string) {
    setForm((current) => ({ ...current, limits: { ...current.limits, [key]: value } }));
    if (errors[key]) setErrors((current) => ({ ...current, [key]: undefined }));
  }

  function submit() {
    setServerError(null);
    const result = validateQuotaForm(form);
    setErrors(result.errors);
    if (!tenantId) {
      setMissingTenant(true);
      return;
    }
    if (!result.body) return;
    save.mutate(
      { tenantId, period: form.period, body: result.body },
      {
        onSuccess: () => {
          toast({ kind: "done", text: `已保存「${tenantName ?? "租户"}」的${PERIOD_LABELS[form.period]}配额` });
          onClose();
        },
        onError: (error) => setServerError(quotaSaveErrorMessage(error)),
      },
    );
  }

  return (
    <form
      className="quota-form"
      noValidate
      onSubmit={(event) => {
        event.preventDefault();
        submit();
      }}
    >
      <div className="quota-form-body">
        {editing ? (
          <p className="quota-form-tenant">
            <strong>{target.quota.tenantName}</strong>
            <span className="pill gray">{PERIOD_LABELS[target.quota.period]}</span>
          </p>
        ) : (
          <>
            <div className="field">
              <span id="quota-tenant-label">租户</span>
              <Select
                labelledBy="quota-tenant-label"
                value={tenantId}
                onChange={(value) => {
                  setTenantId(value);
                  setMissingTenant(false);
                }}
                options={tenantOptions}
                placeholder={tenants.isPending ? "正在加载租户…" : "选择租户"}
                searchable="搜索租户"
              />
              {missingTenant ? (
                <p className="field-error" role="alert">
                  请选择要设置配额的租户
                </p>
              ) : null}
            </div>
            <div className="field">
              <span id="quota-period-label">周期</span>
              <SegmentedControl
                id="quota-period"
                role="radiogroup"
                ariaLabel="配额周期"
                size="sm"
                value={form.period}
                onChange={(period) => setForm((current) => ({ ...current, period }))}
                options={PERIOD_OPTIONS}
              />
              <p className="field-hint">同一租户同一周期已有配额时，保存会覆盖它。</p>
            </div>
          </>
        )}

        {QUOTA_METRICS.map((metric) => {
          const id = `quota-limit-${metric.limit}`;
          return (
            <div className="field" key={metric.limit}>
              <label htmlFor={id}>
                {metric.label}上限{metric.unit ? `（${metric.unit}）` : ""}
              </label>
              <input
                id={id}
                className="input"
                inputMode="numeric"
                autoComplete="off"
                placeholder="不限"
                value={form.limits[metric.limit]}
                aria-invalid={errors[metric.limit] ? true : undefined}
                aria-describedby={errors[metric.limit] ? `${id}-error` : undefined}
                onChange={(event) => setLimit(metric.limit, event.target.value)}
              />
              {errors[metric.limit] ? (
                <p className="field-error" id={`${id}-error`} role="alert">
                  {errors[metric.limit]}
                </p>
              ) : null}
            </div>
          );
        })}

        <div className="field">
          <span id="quota-exceed-label">超额行为</span>
          <SegmentedControl
            id="quota-on-exceed"
            role="radiogroup"
            ariaLabel="超额行为"
            size="sm"
            value={form.onExceed}
            onChange={(onExceed) => setForm((current) => ({ ...current, onExceed }))}
            options={ON_EXCEED_OPTIONS}
          />
          <p className="field-hint">
            {form.onExceed === "block"
              ? "阻断：超额后该租户用户发起识题、变式等调用会收到 quota_exceeded，界面提示联系学校管理员或平台运营。"
              : "仅告警：超额后只在配额页给出提醒，调用不受影响。"}
          </p>
        </div>

        {serverError ? (
          <p className="form-error" role="alert" data-quota-server-error="">
            {serverError}
          </p>
        ) : null}
      </div>
      <div className="quota-form-foot">
        <button type="button" className="btn" onClick={onClose}>
          取消
        </button>
        <button type="submit" className="btn btn-primary" disabled={save.isPending}>
          {save.isPending ? "保存中…" : "保存"}
        </button>
      </div>
    </form>
  );
}

/** 新增 / 编辑一个租户周期配额的右侧面板。每次打开用新 key 重建表单，状态不串。 */
export function QuotaSheet({ target, onClose }: QuotaSheetProps) {
  const key = target === null ? "closed" : target.mode === "new" ? "new" : `${target.quota.tenantId}:${target.quota.period}`;
  return (
    <Sheet
      open={target !== null}
      onClose={onClose}
      width={460}
      minWidth={380}
      resizable={false}
      title={target?.mode === "edit" ? "编辑配额" : "新增配额"}
    >
      {target ? <SheetForm key={key} target={target} onClose={onClose} /> : null}
    </Sheet>
  );
}
