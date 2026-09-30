/**
 * 新增向导第 1 步：服务商模板卡片，按「国内 / 海外 / 本机」分组（docs/rebuild/10c §2.1）。
 * Base URL 为空的模板（「自定义」）单独放在最后一组——它不属于任何地区。
 */
import { dateText } from "@jianti/domain";
import { ProviderAvatar } from "./ProviderAvatar";

/** 服务商模板的展示字段（结构与 api-client 的 `ModelPreset` 兼容，本包不 import api-client）。 */
export interface ProviderPresetItem {
  id: string;
  name: string;
  logo: string | null;
  note: string | null;
  region: "cn" | "global" | "local";
  baseUrl: string;
  apiKeyUrl: string | null;
  visionModelCount: number;
}

interface TemplatePickerProps<P extends ProviderPresetItem> {
  presets: readonly P[];
  selectedId: string | null;
  catalogFetchedAt: string | null;
  onSelect: (preset: P) => void;
}

type GroupKey = ProviderPresetItem["region"] | "other";

const GROUPS: readonly { key: GroupKey; label: string }[] = [
  { key: "cn", label: "国内" },
  { key: "global", label: "海外" },
  { key: "local", label: "本机" },
  { key: "other", label: "其他" },
];

function groupOf(preset: ProviderPresetItem): GroupKey {
  return preset.baseUrl === "" ? "other" : preset.region;
}

export function TemplatePicker<P extends ProviderPresetItem>({
  presets,
  selectedId,
  catalogFetchedAt,
  onSelect,
}: TemplatePickerProps<P>) {
  return (
    <div className="model-template-picker">
      {GROUPS.map(({ key, label }) => {
        const items = presets.filter((preset) => groupOf(preset) === key);
        if (items.length === 0) return null;
        return (
          <section className="model-template-group" key={key} aria-label={`${label}服务商`}>
            <h4>{label}</h4>
            <ul className="model-template-grid">
              {items.map((preset) => {
                const selected = preset.id === selectedId;
                return (
                  <li key={preset.id} className={`model-template-card${selected ? " selected" : ""}`}>
                    <button
                      type="button"
                      className="model-template-select"
                      aria-pressed={selected}
                      data-preset-id={preset.id}
                      onClick={() => onSelect(preset)}
                    >
                      <ProviderAvatar logo={preset.logo} name={preset.name} size={28} />
                      <span className="model-template-copy">
                        <strong>{preset.name}</strong>
                        {preset.note && <small>{preset.note}</small>}
                      </span>
                    </button>
                    <div className="model-template-meta">
                      {preset.visionModelCount > 0 && (
                        <span className="pill green">{preset.visionModelCount} 个看图模型</span>
                      )}
                      {preset.apiKeyUrl && (
                        <a href={preset.apiKeyUrl} target="_blank" rel="noreferrer">
                          获取 API Key ↗
                        </a>
                      )}
                    </div>
                  </li>
                );
              })}
            </ul>
          </section>
        );
      })}
      <p className="model-template-footer">
        服务商图标：LobeHub Icons（MIT）· 模型目录：models.dev（MIT）
        {catalogFetchedAt ? `，数据截至 ${dateText(catalogFetchedAt)}` : ""}
      </p>
    </div>
  );
}
