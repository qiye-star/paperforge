/**
 * 一条模型配置的卡片（docs/rebuild/10c §3.1）。`canManage` 是服务端算好的结论（平台配置、别人的
 * 个人配置都是 `false`），为 `false` 时整张卡只读，不渲染任何操作按钮。
 */
import { LoaderCircle, Pencil, Power, Trash2, Wifi } from "lucide-react";

import { StatusMark } from "@jianti/ui";
import type { ModelProfile } from "@jianti/api-client";

import { cachedPriceText, dateTimeText, msToSeconds, PROTOCOL_LABELS, priceText } from "../shared/format";
import { ProviderAvatar } from "./ProviderAvatar";

export type CardAction = "test" | "toggle" | "delete";

export interface CardFeedback {
  tone: "success" | "error";
  text: string;
}

interface ProfileCardProps {
  profile: ModelProfile;
  logo: string | null;
  isDefault: boolean;
  editing: boolean;
  /** 本卡片正在进行的操作；任何卡片有操作进行中时，其余按钮也一并禁用。 */
  busyAction: CardAction | null;
  anyBusy: boolean;
  feedback: CardFeedback | null;
  onTest: () => void;
  onEdit: () => void;
  onToggleEnabled: () => void;
  onDelete: () => void;
}

function scopePill(profile: ModelProfile): { label: string; tone: string } {
  if (profile.scope === "platform") return { label: "平台提供", tone: "dark" };
  if (profile.scope === "tenant") return { label: "本校共享", tone: "green" };
  return { label: profile.canManage ? "我的" : "个人", tone: "gray" };
}

function connectionState(profile: ModelProfile): { className: string; label: string } {
  if (!profile.lastTestedAt) return { className: "unknown", label: "尚未测试" };
  const when = dateTimeText(profile.lastTestedAt);
  if (profile.lastTestStatus === "success") return { className: "success", label: `连接正常 · ${when}` };
  return { className: "failed", label: `连接异常 · ${when}` };
}

export function ProfileCard({
  profile,
  logo,
  isDefault,
  editing,
  busyAction,
  anyBusy,
  feedback,
  onTest,
  onEdit,
  onToggleEnabled,
  onDelete,
}: ProfileCardProps) {
  const scope = scopePill(profile);
  const connection = connectionState(profile);
  const classes = ["model-profile-card", editing ? "editing" : "", profile.enabled ? "" : "disabled"]
    .filter(Boolean)
    .join(" ");

  return (
    <article className={classes} data-profile-id={profile.id} aria-label={profile.displayName}>
      <div className="model-profile-main model-card-main">
        <ProviderAvatar logo={logo} name={profile.displayName} size={34} />
        <div className="model-profile-copy">
          <div>
            <strong>{profile.displayName}</strong>
            <span className={`pill ${scope.tone} model-scope-pill`}>{scope.label}</span>
            {isDefault && <span className="pill green model-default-pill">全校默认</span>}
            {!profile.enabled && <span className="pill gray">已停用</span>}
          </div>
          <p>{profile.model}</p>
          <small>
            {PROTOCOL_LABELS[profile.provider]} · {profile.baseUrl}
          </small>
        </div>
      </div>

      <div className="model-card-facts">
        <span>Key {profile.apiKeyMask ?? "未保存"}</span>
        <span className={profile.isMultimodal ? "yes" : "no"}>{profile.isMultimodal ? "支持看图" : "不支持看图"}</span>
        <span>超时 {msToSeconds(profile.timeoutMs)} 秒</span>
      </div>

      <div className="model-price-line">
        <span>输入 {priceText(profile.inputPricePerMillion)}</span>
        <span>缓存输入 {cachedPriceText(profile.cachedInputPricePerMillion, "输入")}</span>
        <span>输出 {priceText(profile.outputPricePerMillion)}</span>
        <span>缓存输出 {cachedPriceText(profile.cachedOutputPricePerMillion, "输出")}</span>
      </div>

      <div className="model-profile-footer">
        <span className={`connection-state ${connection.className}`} title={profile.lastTestMessage ?? undefined}>
          {connection.label}
        </span>
        {profile.canManage ? (
          <div className="model-card-actions">
            <button
              className="btn btn-small"
              type="button"
              disabled={anyBusy || !profile.enabled}
              title={profile.enabled ? "会发送一张小图，产生极少费用" : "先启用这条配置再测试"}
              onClick={onTest}
            >
              {busyAction === "test" ? <LoaderCircle className="spin" size={13} /> : <Wifi size={13} />}
              测试连接
            </button>
            <button className="btn btn-small" type="button" disabled={anyBusy} onClick={onEdit}>
              <Pencil size={13} />
              编辑
            </button>
            <button className="btn btn-small" type="button" disabled={anyBusy} onClick={onToggleEnabled}>
              {busyAction === "toggle" ? <LoaderCircle className="spin" size={13} /> : <Power size={13} />}
              {profile.enabled ? "停用" : "启用"}
            </button>
            <button
              className="icon-danger"
              type="button"
              aria-label={`删除 ${profile.displayName}`}
              title="删除"
              disabled={anyBusy}
              onClick={onDelete}
            >
              {busyAction === "delete" ? <LoaderCircle className="spin" size={14} /> : <Trash2 size={14} />}
            </button>
          </div>
        ) : (
          <small className="model-card-readonly">只读</small>
        )}
      </div>

      {busyAction === "test" && (
        <p className="model-card-feedback" role="status">
          <StatusMark kind="running" label="正在测试连接" size={16} />
          <span>正在测试连接…</span>
        </p>
      )}
      {busyAction !== "test" && profile.lastTestStatus === "failed" && profile.lastTestMessage && !feedback && (
        <p className="model-card-feedback error" role="alert">
          <StatusMark kind="notice" label={profile.lastTestMessage} size={16} />
          <span>{profile.lastTestMessage}</span>
        </p>
      )}
      {busyAction !== "test" && feedback && (
        <p className={`model-card-feedback ${feedback.tone}`} role={feedback.tone === "error" ? "alert" : "status"}>
          <StatusMark kind={feedback.tone === "success" ? "done" : "notice"} label={feedback.text} size={16} />
          <span>{feedback.text}</span>
        </p>
      )}
    </article>
  );
}
