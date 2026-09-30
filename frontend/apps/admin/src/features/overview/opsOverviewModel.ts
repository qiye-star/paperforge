/**
 * 运营概览「需要运营处理」清单的纯逻辑（14 G1）。
 * 红圈（attention）只给真正要人动手的事：健康检查失败、有租户正被配额阻断。
 * 系统降级 / 读不到健康数据是琥珀（notice）；待采纳的校本共享题是中性圈（queued，属日常工作，不催）。
 */
import type { HealthStatus } from "@jianti/api-client";
import type { StatusKind } from "@jianti/ui";

export interface AttentionInput {
  /** `undefined` = 还在读取或读取失败（由 `healthFailed` 区分）。 */
  health?: HealthStatus;
  healthFailed?: boolean;
  /** 此刻被配额阻断的租户数（`onExceed=block` 且已超额）。 */
  blockingTenants: number;
  /** 配额只读了第一页：数字是下限。 */
  blockingIsLowerBound?: boolean;
  /** 待采纳的校本共享题总数。 */
  pendingAdoption: number;
}

export interface AttentionItem {
  key: "health" | "quota" | "adoption";
  kind: StatusKind;
  title: string;
  detail: string;
  to: string;
  cta: string;
}

export function attentionItems(input: AttentionInput): AttentionItem[] {
  const items: AttentionItem[] = [];
  if (input.health === "down") {
    items.push({ key: "health", kind: "attention", title: "系统健康检查有失败项", detail: "数据库、队列或模型连接等有检查没有通过，需要运营处理。", to: "/health", cta: "查看健康" });
  } else if (input.health === "degraded") {
    items.push({ key: "health", kind: "notice", title: "系统部分检查降级", detail: "暂时不影响使用，建议关注是否在恶化。", to: "/health", cta: "查看健康" });
  } else if (input.healthFailed) {
    items.push({ key: "health", kind: "notice", title: "读不到系统健康数据", detail: "请稍后刷新；持续读不到时到健康页确认。", to: "/health", cta: "查看健康" });
  }
  if (input.blockingTenants > 0) {
    const count = `${input.blockingIsLowerBound ? "至少 " : ""}${input.blockingTenants}`;
    items.push({
      key: "quota",
      kind: "attention",
      title: `${count} 个租户正被配额阻断`,
      detail: "这些租户的识题 / 变式请求会被拒绝，需要调整配额或联系学校。",
      to: "/quotas",
      cta: "去配额页",
    });
  }
  if (input.pendingAdoption > 0) {
    items.push({
      key: "adoption",
      kind: "queued",
      title: `${input.pendingAdoption} 道校本共享题待采纳`,
      detail: "学校共享到校本库的题，等待你决定是否收进公共题库。",
      to: "/public-bank",
      cta: "去采纳",
    });
  }
  return items;
}
