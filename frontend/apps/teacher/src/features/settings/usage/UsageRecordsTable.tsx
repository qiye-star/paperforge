import { useState } from "react";
import { ChevronLeft, ChevronRight, LoaderCircle } from "lucide-react";

import { Select, type SelectOption } from "@jianti/ui";
import { ApiError, useUsageRecords, type UsagePurpose, type UsageRecord } from "@jianti/api-client";

import { exactNumber, money, monthLabel, PURPOSE_OPTIONS, purposeLabel, recordTime } from "./format";
import { DELETED_PROFILE_LABEL } from "./usageSeries";

export const RECORDS_PAGE_SIZE = 20;

export interface UsageRecordsTableProps {
  month: string;
  /** 按配置筛选；已删除的配置没法按 id 筛，此时为 undefined 并由 `unfilterableProfile` 说明。 */
  modelProfileId?: string;
  unfilterableProfile?: boolean;
  /** 学校管理员看全校，需要知道是哪位教师的调用。 */
  showTeacher: boolean;
}

function TokenCell({ value, cached }: { value: number; cached: number }) {
  return (
    <td className="num">
      {exactNumber(value)}
      {cached > 0 ? <small>缓存 {exactNumber(cached)}</small> : null}
    </td>
  );
}

function RecordRow({ record, showTeacher }: { record: UsageRecord; showTeacher: boolean }) {
  return (
    <tr>
      <td>{recordTime(record.createdAt)}</td>
      {showTeacher ? <td>{record.userDisplayName ?? "—"}</td> : null}
      <td>{purposeLabel(record.purpose)}</td>
      <td>
        <span className="usage-record-profile">{record.profileDisplayName ?? DELETED_PROFILE_LABEL}</span>
        <small>{record.model}</small>
      </td>
      <td className="num">{record.pageCount > 0 ? exactNumber(record.pageCount) : "—"}</td>
      <TokenCell value={record.inputTokens} cached={record.cachedInputTokens} />
      <TokenCell value={record.outputTokens} cached={record.cachedOutputTokens} />
      <td className="num">{money(record.costCny)}</td>
    </tr>
  );
}

/**
 * 调用明细。页码与用途筛选是组件内状态；月份或配置变化时由父级换 `key` 重建，页码自然回到 1。
 */
export function UsageRecordsTable({ month, modelProfileId, unfilterableProfile, showTeacher }: UsageRecordsTableProps) {
  const [page, setPage] = useState(1);
  const [purpose, setPurpose] = useState<UsagePurpose | "">("");
  const query = useUsageRecords({
    page,
    pageSize: RECORDS_PAGE_SIZE,
    month,
    purpose: purpose === "" ? undefined : purpose,
    modelProfileId,
  });
  const records = query.data?.items ?? [];
  const pagination = query.data?.pagination;
  const total = pagination?.total ?? 0;
  const pageCount = Math.max(1, pagination?.pageCount ?? 1);
  const NO_PURPOSE = "";
  const purposeOptions: SelectOption[] = [
    { value: NO_PURPOSE, label: "全部用途" },
    ...PURPOSE_OPTIONS.map((option) => ({ value: option, label: purposeLabel(option) })),
  ];

  return (
    <section className="card usage-section usage-records-panel" aria-labelledby="usage-records-heading">
      <div className="usage-section-head">
        <div>
          <h2 id="usage-records-heading">调用明细</h2>
          <p>
            {monthLabel(month)}
            {query.data ? ` · 共 ${exactNumber(total)} 次调用` : ""}
            {unfilterableProfile ? " · 已删除的配置无法单独筛选，下表显示全部模型" : ""}
          </p>
        </div>
        <Select
          variant="sm"
          ariaLabel="筛选用途"
          value={purpose}
          options={purposeOptions}
          onChange={(value) => {
            setPurpose(value as UsagePurpose | "");
            setPage(1);
          }}
        />
      </div>

      {query.isPending ? (
        <div className="usage-records-loading">
          <LoaderCircle className="spin" size={16} /> 正在读取调用明细…
        </div>
      ) : query.isError ? (
        <div className="form-error usage-error" role="alert">
          <span>
            调用明细读取失败
            {query.error instanceof ApiError ? `：${query.error.detail}` : "，请检查网络后重试。"}
          </span>
          <button type="button" className="btn" onClick={() => void query.refetch()}>
            重试
          </button>
        </div>
      ) : records.length === 0 ? (
        <div className="usage-empty">没有符合条件的调用记录。</div>
      ) : (
        <>
          <div className={`usage-records-scroll${query.isPlaceholderData ? " is-stale" : ""}`}>
            <table className="usage-records-table">
              <thead>
                <tr>
                  <th scope="col">时间</th>
                  {showTeacher ? <th scope="col">教师</th> : null}
                  <th scope="col">用途</th>
                  <th scope="col">模型配置</th>
                  <th scope="col" className="num">页数</th>
                  <th scope="col" className="num">输入 Token</th>
                  <th scope="col" className="num">输出 Token</th>
                  <th scope="col" className="num">费用</th>
                </tr>
              </thead>
              <tbody>
                {records.map((record) => (
                  <RecordRow key={record.id} record={record} showTeacher={showTeacher} />
                ))}
              </tbody>
            </table>
          </div>
          <nav className="bank-pagination" aria-label="调用明细分页">
            <button
              type="button"
              aria-label="上一页"
              disabled={page <= 1 || query.isPlaceholderData}
              onClick={() => setPage(Math.max(1, page - 1))}
            >
              <ChevronLeft size={14} /> 上一页
            </button>
            <span>
              第 {page} / {pageCount} 页
            </span>
            <button
              type="button"
              aria-label="下一页"
              disabled={page >= pageCount || query.isPlaceholderData}
              onClick={() => setPage(Math.min(pageCount, page + 1))}
            >
              下一页 <ChevronRight size={14} />
            </button>
          </nav>
        </>
      )}
    </section>
  );
}
