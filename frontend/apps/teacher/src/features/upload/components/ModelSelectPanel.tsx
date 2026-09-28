/**
 * 模型配置面板（docs/plan/10 §2.2、docs/rebuild/10 §1.5）。
 *
 * **没有已启用配置时显示"等待模型配置"，不是错误。** 这是规格里明确要保留的体验：没配模型
 * 也能上传，原卷与页面图照常落盘，任务停在 `waiting_model`，配好后重试即可（不重传）。所以
 * 这个分支既不用 `.error` 样式，也不写"失败"，只给一个中性的等待态 + 去配置的入口。
 *
 * **显示的默认值必须等于实际会用的值**（findings fix round 2，finding #2）：没有显式选择时面板
 * 显示 `enabled[0]`，此前那个回退值**没有上报给页面**，队列请求因此不带 `profileId`，服务端改用
 * 自己那条不一定等于 `enabled[0]` 的链——界面显示 A、实际用 B。现在回退值经 `onSelect` 上报，
 * 页面的 `selectedProfileId` 与面板显示的选项恒等，再由它喂给上传编排。
 */
import { useEffect } from "react";

import type { ModelProfile } from "@jianti/api-client";
import { Select } from "@jianti/ui";
import { Link } from "react-router";

interface ModelSelectPanelProps {
  profiles: readonly ModelProfile[];
  isLoading: boolean;
  hasError: boolean;
  selectedProfileId: string | null;
  /** 学校管理员设的全校默认（`GET /models` 的 `defaultProfileId`），没有手动选择时优先用它。 */
  defaultProfileId?: string | null;
  onSelect: (profileId: string) => void;
}

export function ModelSelectPanel({
  profiles,
  isLoading,
  hasError,
  selectedProfileId,
  defaultProfileId = null,
  onSelect,
}: ModelSelectPanelProps) {
  const enabled = profiles.filter((profile) => profile.enabled);
  // 面板要显示的回退值（没有显式选择时就是它）：全校默认 → 第一个支持看图的 → 第一个启用的。
  const fallbackId =
    enabled.find((profile) => profile.id === defaultProfileId)?.id ??
    enabled.find((profile) => profile.isMultimodal)?.id ??
    enabled[0]?.id ??
    null;

  // 把回退值上报给页面：页面用它既喂面板（显示）也喂上传编排（实际入队），两处同一个值。
  // 这条 effect 必须在下面几个早退之前调用（hooks 规则）；`isLoading`/`hasError`/无启用配置时
  // `fallbackId` 为 null，effect 什么也不做。
  useEffect(() => {
    if (selectedProfileId === null && fallbackId !== null) onSelect(fallbackId);
  }, [selectedProfileId, fallbackId, onSelect]);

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

  const selected = selectedProfileId ?? fallbackId ?? "";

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
        <Select
          variant="field"
          ariaLabel="识题模型"
          value={selected || null}
          options={enabled.map((profile) => ({
            value: profile.id,
            label: profile.displayName + (profile.isMultimodal ? "" : "（非多模态）"),
          }))}
          onChange={onSelect}
        />
      </div>
    </section>
  );
}
