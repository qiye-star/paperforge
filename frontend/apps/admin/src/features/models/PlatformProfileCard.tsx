/**
 * 运营端模型池的一张配置卡片（docs/plan/14 Wave B · B3）。
 *
 * - 启用 / 停用是一个开关（`role="switch"`）；「默认」徽标标出当前默认配置，其余启用的配置可「设为默认」。
 * - 最近一次连接测试用 `StatusMark` 表示：成功 = 绿勾，失败 = 琥珀感叹号（**不是朱红**：连接失败是运营可自行
 *   排查的系统提示，红圈只留给「需要人立即处理」的事），从未测试 = 空圈。
 * - 价格摘要一行；卡片本身不做数据请求，操作全部经回调交给页面。
 * - 校级自带 Key 页（`ByokPage`）复用这张卡：不传 `onReprice` 就不显示「重算历史用量」（那是运营才有的动作），
 *   `isDefault` / `defaultLabel` / `setDefaultLabel` 换成「全校默认」的说法（租户默认来自列表的 `defaultProfileId`）。
 */
import { LoaderCircle, Pencil, RotateCcw, Star, Trash2, Wifi } from "lucide-react";

import { ProviderAvatar, StatusMark, type StatusKind } from "@jianti/ui";
import { cachedPriceText, dateTimeText, msToSeconds, priceText } from "@jianti/domain";
import type { ModelProfile } from "@jianti/api-client";

import { PROTOCOL_LABELS } from "./poolFormat";

export type CardAction = "test" | "toggle" | "default" | "delete";

export interface CardFeedback {
  tone: "success" | "error";
  text: string;
}

interface PlatformProfileCardProps {
  profile: ModelProfile;
  logo: string | null;
  editing: boolean;
  /** 本卡片正在进行的操作；任何卡片有操作进行中时，其余按钮也一并禁用。 */
  busyAction: CardAction | null;
  anyBusy: boolean;
  feedback: CardFeedback | null;
  onTest: () => void;
  onEdit: () => void;
  onToggleEnabled: () => void;
  onSetDefault: () => void;
  /** 不传则不显示「重算历史用量」。 */
  onReprice?: () => void;
  onDelete: () => void;
  /** 缺省取 `profile.isDefault`（平台池）；校级页用列表的 `defaultProfileId` 判断后传入。 */
  isDefault?: boolean;
  defaultLabel?: string;
  setDefaultLabel?: string;
}

function lastTestMark(profile: Pick<ModelProfile, "lastTestedAt" | "lastTestStatus">): {
  kind: StatusKind;
  label: string;
} {
  if (!profile.lastTestedAt) return { kind: "queued", label: "尚未测试" };
  const when = dateTimeText(profile.lastTestedAt);
  if (profile.lastTestStatus === "success") return { kind: "done", label: `连接正常 · ${when}` };
  return { kind: "notice", label: `连接异常 · ${when}` };
}

export function PlatformProfileCard({
  profile,
  logo,
  editing,
  busyAction,
  anyBusy,
  feedback,
  onTest,
  onEdit,
  onToggleEnabled,
  onSetDefault,
  onReprice,
  onDelete,
  isDefault: isDefaultProp,
  defaultLabel = "默认",
  setDefaultLabel = "设为默认",
}: PlatformProfileCardProps) {
  const isDefault = isDefaultProp ?? profile.isDefault;
  const mark = lastTestMark(profile);
  const classes = ["model-profile-card", "pool-card", editing ? "editing" : "", profile.enabled ? "" : "disabled"]
    .filter(Boolean)
    .join(" ");

  return (
    <article className={classes} data-profile-id={profile.id} aria-label={profile.displayName}>
      <div className="pool-card-head">
        <div className="pool-card-main">
          <ProviderAvatar logo={logo} name={profile.displayName} size={34} />
          <div className="model-profile-copy">
            <div>
              <strong>{profile.displayName}</strong>
              {isDefault && <span className="pill green pool-default-pill">{defaultLabel}</span>}
            </div>
            <p>{profile.model}</p>
            <small>
              {PROTOCOL_LABELS[profile.provider]} · {profile.baseUrl}
            </small>
          </div>
        </div>
        <button
          type="button"
          role="switch"
          aria-checked={profile.enabled}
          aria-label={`${profile.enabled ? "停用" : "启用"} ${profile.displayName}`}
          className="pool-switch"
          disabled={anyBusy}
          onClick={onToggleEnabled}
        >
          {busyAction === "toggle" ? <LoaderCircle className="spin" size={12} /> : <span className="pool-switch-knob" />}
          <span className="pool-switch-label">{profile.enabled ? "已启用" : "已停用"}</span>
        </button>
      </div>

      <div className="pool-card-facts">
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
        <span className="pool-test-state" title={profile.lastTestMessage ?? undefined}>
          <StatusMark kind={mark.kind} label={mark.label} size={16} />
          <span>{mark.label}</span>
        </span>
        <div className="pool-card-actions">
          <button
            className="btn btn-small"
            type="button"
            disabled={anyBusy || !profile.enabled}
            title={profile.enabled ? "走真实的看图请求，会发送一张小图" : "先启用这条配置再测试"}
            onClick={onTest}
          >
            {busyAction === "test" ? <LoaderCircle className="spin" size={13} /> : <Wifi size={13} />}
            测试连接
          </button>
          {!isDefault && (
            <button
              className="btn btn-small"
              type="button"
              disabled={anyBusy || !profile.enabled}
              title={profile.enabled ? "让选模型时优先使用这条配置" : "先启用这条配置再设为默认"}
              onClick={onSetDefault}
            >
              {busyAction === "default" ? <LoaderCircle className="spin" size={13} /> : <Star size={13} />}
              {setDefaultLabel}
            </button>
          )}
          <button className="btn btn-small" type="button" disabled={anyBusy} onClick={onEdit}>
            <Pencil size={13} />
            编辑
          </button>
          {onReprice && (
            <button className="btn btn-small" type="button" disabled={anyBusy} onClick={onReprice}>
              <RotateCcw size={13} />
              重算历史用量
            </button>
          )}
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
      </div>

      {busyAction === "test" && (
        <p className="model-card-feedback" role="status">
          <StatusMark kind="running" label="正在测试连接" size={16} />
          <span>正在测试连接…</span>
        </p>
      )}
      {busyAction !== "test" && profile.lastTestStatus === "failed" && profile.lastTestMessage && !feedback && (
        <p className="pool-feedback attention-soft" role="status">
          <StatusMark kind="notice" label={profile.lastTestMessage} size={16} />
          <span>{profile.lastTestMessage}</span>
        </p>
      )}
      {busyAction !== "test" && feedback && (
        <p
          className={`pool-feedback ${feedback.tone === "success" ? "ok" : "attention-soft"}`}
          role={feedback.tone === "error" ? "alert" : "status"}
        >
          <StatusMark kind={feedback.tone === "success" ? "done" : "notice"} label={feedback.text} size={16} />
          <span>{feedback.text}</span>
        </p>
      )}
    </article>
  );
}
