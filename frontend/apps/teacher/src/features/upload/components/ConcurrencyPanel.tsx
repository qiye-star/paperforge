/**
 * 并发数面板（docs/plan/10 §2.2、docs/rebuild/10 §1.4）。
 *
 * "应用"把值转发给 `useUploadOrchestration` 的 `setConcurrency`（页面接线）——那个函数会
 * **同时**更新下一次的初始值并转发给正在跑的 controller，所以批次进行中调它立刻重开槽位。
 * 页面还会把这个值 `PUT /queue/concurrency` 持久化，并让 `/queue/events` 的 `snapshot` 把别
 * 的标签页改动喂回来，因此这里的 `value` 是"当前权威值"，不是本地草稿。
 *
 * 输入用本地 `draft` 承接键盘输入，`value` 变化时同步——避免教师正在输入时被 SSE 推来的值
 * 打断，又能在没有输入时跟随服务端。
 *
 * **持久化失败（`PUT /queue/concurrency` 被拒）由 `error` prop 显式呈现**：错误行走面板内的
 * `p.error`（house pattern，不是 toast），同时页面会把 `value` 回滚到上一个已生效的值——
 * `value` 一退回，下面的 `useEffect` 就把 `draft` 同步回去，输入框不会停在被拒的新值上
 * （findings fix round 1，对应报告 Concern 4）。
 */
import { useEffect, useState } from "react";

import { DEFAULT_UPLOAD_CONCURRENCY, MAX_UPLOAD_CONCURRENCY, normalizeUploadConcurrency } from "@jianti/domain";

interface ConcurrencyPanelProps {
  value: number;
  onApply: (value: number) => void;
  isRunning: boolean;
  /** 服务端持久化（`PUT /queue/concurrency`）进行中——给按钮一个 disabled 状态。 */
  saving?: boolean;
  /**
   * 持久化失败的中文说明（`ApiError.message`）；非空时在面板内呈现，且此时 `value` 已被页面
   * 回滚到旧值。缺省/`null` 表示没有失败（成功或尚未应用）。
   */
  error?: string | null;
}

export function ConcurrencyPanel({
  value,
  onApply,
  isRunning,
  saving = false,
  error = null,
}: ConcurrencyPanelProps) {
  const [draft, setDraft] = useState(String(value));

  useEffect(() => {
    setDraft(String(value));
  }, [value]);

  const parsed = Number(draft);
  const valid = Number.isFinite(parsed) && parsed >= 1 && parsed <= MAX_UPLOAD_CONCURRENCY;

  function apply(): void {
    const next = normalizeUploadConcurrency(parsed, value);
    setDraft(String(next));
    onApply(next);
  }

  return (
    <section className="upload-concurrency" aria-label="并发数">
      <div className="upload-concurrency-copy">
        <span aria-hidden="true">⇉</span>
        <div>
          <strong>并发上传数</strong>
          <small>
            同一时间处理的文件数（1~{MAX_UPLOAD_CONCURRENCY}），批次进行中调整立即生效
            {isRunning ? " · 本批进行中" : ""}
          </small>
        </div>
      </div>
      <div className="upload-concurrency-inputs">
        <label>
          <input
            type="number"
            min={1}
            max={MAX_UPLOAD_CONCURRENCY}
            value={draft}
            aria-label="并发数"
            onChange={(event) => setDraft(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter") apply();
            }}
          />
          <span>份</span>
        </label>
        <button type="button" className="btn" disabled={!valid || saving} onClick={apply}>
          应用
        </button>
      </div>
      <p className={isRunning ? "success" : undefined}>
        当前并发 {value} 份（默认 {DEFAULT_UPLOAD_CONCURRENCY}）。
      </p>
      {error ? (
        <p className="error" role="alert">
          并发设置没能保存：{error}（仍按 {value} 份进行）
        </p>
      ) : null}
    </section>
  );
}
