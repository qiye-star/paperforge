/**
 * 全校默认模型（docs/rebuild/10c §2.4）：只有学校管理员能设，且只能选**已启用**的本校共享 / 平台
 * 配置。角色判断只决定显示与否，服务端仍按 404/422 兜底。教师只看到一行只读说明（没设默认时什么都不显示）。
 */
import { useId } from "react";
import { LoaderCircle } from "lucide-react";

import { Select, type SelectOption } from "@jianti/ui";
import type { ModelProfile } from "@jianti/api-client";

const NOT_SET = "";

interface DefaultModelSelectProps {
  profiles: readonly ModelProfile[];
  defaultProfileId: string | null;
  canEdit: boolean;
  pending?: boolean;
  onChange: (profileId: string | null) => void;
}

function isDefaultCandidate(profile: ModelProfile): boolean {
  return profile.enabled && (profile.scope === "tenant" || profile.scope === "platform");
}

const SCOPE_SUFFIX: Readonly<Record<ModelProfile["scope"], string>> = {
  platform: "平台提供",
  tenant: "本校共享",
  personal: "个人",
};

export function DefaultModelSelect({ profiles, defaultProfileId, canEdit, pending = false, onChange }: DefaultModelSelectProps) {
  const selectId = useId();
  const current = profiles.find((profile) => profile.id === defaultProfileId) ?? null;

  if (!canEdit) {
    if (!current) return null;
    return (
      <p className="model-default-readonly">
        全校默认模型：<strong>{current.displayName}</strong>（由学校管理员设置）
      </p>
    );
  }

  const candidates = profiles.filter(isDefaultCandidate);
  // 当前默认若已停用，仍作为一个选项留着，否则下拉会显示成别的值。
  const staleCurrent = current && !candidates.includes(current) ? current : null;

  const options: SelectOption[] = [
    { value: NOT_SET, label: "不指定" },
    ...candidates.map((profile) => ({ value: profile.id, label: `${profile.displayName}（${SCOPE_SUFFIX[profile.scope]}）` })),
    ...(staleCurrent
      ? [{ value: staleCurrent.id, label: `${staleCurrent.displayName}（已停用）`, disabled: true }]
      : []),
  ];

  return (
    <section className="card model-default-bar" aria-label="全校默认模型">
      <div>
        <label id={selectId}>
          <strong>全校默认模型</strong>
        </label>
        <small>教师上传时没有手动选择模型，就用这个配置识题。只能选本校共享或平台提供的配置。</small>
      </div>
      <div className="model-default-control">
        <Select
          variant="field"
          name="defaultProfileId"
          labelledBy={selectId}
          value={defaultProfileId ?? NOT_SET}
          disabled={pending}
          neutralValue={NOT_SET}
          options={options}
          onChange={(value) => onChange(value || null)}
        />
        {pending && <LoaderCircle className="spin" size={15} aria-label="正在保存" />}
      </div>
    </section>
  );
}
