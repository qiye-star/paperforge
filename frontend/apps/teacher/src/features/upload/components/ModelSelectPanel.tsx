/**
 * 模型配置面板（docs/plan/10 §2.2、docs/rebuild/10 §1.5）。
 *
 * **没有已启用配置时显示"等待模型配置"，不是错误。** 这是规格里明确要保留的体验：没配模型
 * 也能上传，原卷与页面图照常落盘，任务停在 `waiting_model`，配好后重试即可（不重传）。所以
 * 这个分支既不用 `.error` 样式，也不写"失败"，只给一个中性的等待态 + 去配置的入口。
 */
import type { ModelProfile } from "@jianti/api-client";
import { Link } from "react-router";

interface ModelSelectPanelProps {
  profiles: readonly ModelProfile[];
  isLoading: boolean;
  hasError: boolean;
  selectedProfileId: string | null;
  onSelect: (profileId: string) => void;
}

export function ModelSelectPanel({
  profiles,
  isLoading,
  hasError,
  selectedProfileId,
  onSelect,
}: ModelSelectPanelProps) {
  const enabled = profiles.filter((profile) => profile.enabled);

  if (isLoading) {
    return (
      <section className="upload-model-setting" aria-label="识题模型">
        <div className="upload-model-copy">
          <span aria-hidden="true">◆</span>
          <div>
            <strong>识题模型</strong>
            <small>正在读取模型配置…</small>
          </div>
        </div>
      </section>
    );
  }

  if (hasError) {
    return (
      <section className="upload-model-setting" aria-label="识题模型">
        <div className="upload-model-copy">
          <span aria-hidden="true">◆</span>
          <div>
            <strong>识题模型</strong>
            <small>暂时无法读取模型配置，上传不受影响。</small>
          </div>
        </div>
      </section>
    );
  }

  if (enabled.length === 0) {
    return (
      <section className="upload-model-setting waiting" aria-label="识题模型">
        <div className="upload-model-copy">
          <span aria-hidden="true">◆</span>
          <div>
            <strong>等待模型配置</strong>
            <small>还没有启用任何模型配置。上传仍可继续，原卷与页面图会照常保存。</small>
          </div>
        </div>
        <div className="upload-model-controls">
          <Link className="btn" to="/settings/models">
            去配置模型
          </Link>
        </div>
        <p>任务会停在「等待模型配置」，配好后直接重试，不用重新上传。</p>
      </section>
    );
  }

  const selected = selectedProfileId ?? enabled[0]?.id ?? "";

  return (
    <section className="upload-model-setting" aria-label="识题模型">
      <div className="upload-model-copy">
        <span aria-hidden="true">◆</span>
        <div>
          <strong>识题模型</strong>
          <small>本次上传的试卷用这个模型识别</small>
        </div>
      </div>
      <div className="upload-model-controls">
        <select value={selected} onChange={(event) => onSelect(event.target.value)}>
          {enabled.map((profile) => (
            <option key={profile.id} value={profile.id}>
              {profile.displayName}
              {profile.isMultimodal ? "" : "（非多模态）"}
            </option>
          ))}
        </select>
      </div>
    </section>
  );
}
