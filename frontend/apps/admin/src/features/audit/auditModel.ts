/** 审计日志页的纯逻辑：动作码 → 中文（未知码回落原文）、日期区间 → ISO、查询组装。 */
import type { AuditLogItem, PlatformAuditLogsQuery, SchoolAuditLogsQuery } from "@jianti/api-client";

export const AUDIT_PAGE_SIZE = 20;

/** 与后端 `AuditAction` 一一对应；后端新增动作而这里没跟上时，页面显示原始码，不会空白。 */
export const AUDIT_ACTION_LABELS: Readonly<Record<string, string>> = {
  "tenant.create": "创建租户",
  "tenant.update": "修改租户",
  "tenant.disable": "停用租户",
  "tenant.enable": "启用租户",
  "tenant.soft_delete": "删除租户",
  "tenant.restore": "恢复租户",
  "tenant_admin.invite": "邀请租户管理员",
  "quota.upsert": "设置配额",
  "quota.delete": "删除配额",
  "model_profile.create": "新建模型配置",
  "model_profile.update": "修改模型配置",
  "model_profile.delete": "删除模型配置",
  "model_profile.set_default": "设为默认模型",
  "model_profile.reprice": "调整模型单价",
  "public_question.adopt": "采纳为公共题",
  "public_question.takedown": "下架公共题",
  "public_question.republish": "重新上架公共题",
  "public_question.update": "修正公共题",
  "school_question.takedown": "下架校本题",
  "preset.publish": "发布预设模板",
  "preset.retire": "停用预设模板",
  "member.invite": "邀请成员",
  "member.revoke_invite": "撤销邀请",
  "member.disable": "停用成员",
  "member.enable": "启用成员",
  "roster.import": "导入名单",
  "user.disable": "停用用户",
  "user.enable": "启用用户",
  "tag_catalog.change": "修改标签体系",
};

export function auditActionLabel(action: string): string {
  return AUDIT_ACTION_LABELS[action] ?? action;
}

export function actorLabel(item: Pick<AuditLogItem, "actorDisplayName" | "actorPool">): string {
  if (item.actorDisplayName) return item.actorDisplayName;
  return item.actorPool === "ops" ? "平台运营" : "系统";
}

export interface AuditFilters {
  tenantId: string;
  action: string;
  /** `YYYY-MM-DD`（北京时间自然日），空串 = 不限。 */
  from: string;
  to: string;
  actor: string;
}

export const EMPTY_AUDIT_FILTERS: AuditFilters = { tenantId: "", action: "", from: "", to: "", actor: "" };

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isUuid(value: string): boolean {
  return UUID_PATTERN.test(value.trim());
}

/** 北京时间当天 00:00 / 当天 23:59:59.999 → UTC ISO；日期不合法 → undefined。 */
export function dayStartIso(day: string): string | undefined {
  const date = new Date(`${day}T00:00:00+08:00`);
  return day && !Number.isNaN(date.getTime()) ? date.toISOString() : undefined;
}

export function dayEndIso(day: string): string | undefined {
  const date = new Date(`${day}T23:59:59.999+08:00`);
  return day && !Number.isNaN(date.getTime()) ? date.toISOString() : undefined;
}

function common(filters: AuditFilters, page: number) {
  const actor = filters.actor.trim();
  return {
    page,
    pageSize: AUDIT_PAGE_SIZE,
    action: filters.action || undefined,
    since: dayStartIso(filters.from),
    until: dayEndIso(filters.to),
    // 只有合法 UUID 才发；半截输入不发请求，避免 422。
    actorUserId: isUuid(actor) ? actor : undefined,
  };
}

export function platformAuditQuery(filters: AuditFilters, page: number): PlatformAuditLogsQuery {
  return { ...common(filters, page), tenantId: filters.tenantId || undefined };
}

export function schoolAuditQuery(filters: AuditFilters, page: number): SchoolAuditLogsQuery {
  return common(filters, page);
}

export function formatDateTime(iso: string): string {
  return new Date(iso).toLocaleString("zh-CN", { hour12: false, timeZone: "Asia/Shanghai" });
}

export function detailJson(detail: unknown): string {
  try {
    return JSON.stringify(detail ?? {}, null, 2);
  } catch {
    return "{}";
  }
}
