/**
 * 「重算历史用量」对话框（docs/plan/14 Wave B · B3）：选日期范围 → 演练（只算不写）→ 看行数与新旧合计 →
 * **第二次显式点击**「确认应用」才真正改写。状态机见 `repriceFlow.ts`。
 *
 * 数据请求经 `run` 注入（页面用 `useRepricePlatformModelProfile`），对话框本身不取数，方便单测。
 */
import { useReducer, useState } from "react";
import { LoaderCircle } from "lucide-react";

import { Dialog, StatusMark } from "@jianti/ui";
import type { ModelProfile, RepriceRequest, RepriceResult } from "@jianti/api-client";

import { describeApiError, describedErrorText } from "./platformErrors";
import {
  buildRepriceRequest,
  canApply,
  canPreview,
  cnyText,
  INITIAL_REPRICE_STATE,
  rangeError,
  repriceReducer,
} from "./repriceFlow";

interface RepriceDialogProps {
  profile: ModelProfile | null;
  onClose: () => void;
  run: (profileId: string, body: RepriceRequest) => Promise<RepriceResult>;
}

export function RepriceDialog({ profile, onClose, run }: RepriceDialogProps) {
  // 每次打开都是全新的一轮：由外层用 `key={profile.id}` 重挂载；关闭时 profile 为 null，但组件仍在（退场动画）。
  return (
    <Dialog
      open={profile !== null}
      onClose={onClose}
      title="重算历史用量"
      description={profile ? `按「${profile.displayName}」当前的单价，重算所选日期范围内的历史用量费用。` : undefined}
      size="md"
      className="reprice-dialog"
    >
      {profile && <RepriceBody key={profile.id} profile={profile} onClose={onClose} run={run} />}
    </Dialog>
  );
}

function RepriceBody({
  profile,
  onClose,
  run,
}: {
  profile: ModelProfile;
  onClose: () => void;
  run: RepriceDialogProps["run"];
}) {
  const [state, dispatch] = useReducer(repriceReducer, INITIAL_REPRICE_STATE);
  const [applyNotice, setApplyNotice] = useState(false);
  const busy = state.step === "previewing" || state.step === "applying";
  const invalidRange = rangeError(state);
  const { result } = state;

  async function preview() {
    setApplyNotice(false);
    dispatch({ type: "previewStarted" });
    try {
      dispatch({ type: "previewSucceeded", result: await run(profile.id, buildRepriceRequest(state, false)) });
    } catch (error) {
      dispatch({ type: "failed", message: describedErrorText(describeApiError(error)) });
    }
  }

  async function apply() {
    if (!canApply(state)) return;
    dispatch({ type: "applyStarted" });
    try {
      dispatch({ type: "applySucceeded", result: await run(profile.id, buildRepriceRequest(state, true)) });
      setApplyNotice(true);
    } catch (error) {
      dispatch({ type: "failed", message: describedErrorText(describeApiError(error)) });
    }
  }

  const aborted = result !== null && Boolean(result.abortedReason);

  return (
    <div className="reprice-body">
      <div className="reprice-range">
        <label>
          <span>开始日期</span>
          <input
            type="date"
            name="from"
            value={state.from}
            disabled={busy}
            onChange={(event) => dispatch({ type: "setFrom", value: event.target.value })}
          />
        </label>
        <label>
          <span>结束日期</span>
          <input
            type="date"
            name="to"
            value={state.to}
            disabled={busy}
            onChange={(event) => dispatch({ type: "setTo", value: event.target.value })}
          />
        </label>
      </div>
      <p className="field-hint">按上海日历日计，含首尾两天；两个都不选 = 这条配置的全部历史用量。</p>
      {invalidRange && <p className="field-error">{invalidRange}</p>}

      {state.error && (
        <p className="form-error" role="alert">
          {state.error}
        </p>
      )}

      {result && aborted && (
        <div className="reprice-notice" role="status">
          <StatusMark kind="notice" label="已中止" size={16} />
          <div>
            <strong>已中止，没有改动任何数据</strong>
            <p>
              命中 {result.rowCount} 条记录。{result.abortedReason}
            </p>
            <p>缩小日期范围后再试一次演练。</p>
          </div>
        </div>
      )}

      {result && !aborted && (
        <dl className="reprice-summary" aria-label={result.applied ? "重算结果" : "演练结果"}>
          <div>
            <dt>命中记录</dt>
            <dd>{result.rowCount} 条</dd>
          </div>
          <div>
            <dt>原合计</dt>
            <dd>{cnyText(result.oldTotalCny)}</dd>
          </div>
          <div>
            <dt>重算后合计</dt>
            <dd>{cnyText(result.newTotalCny)}</dd>
          </div>
          <div>
            <dt>差额</dt>
            <dd>
              {result.oldTotalCny !== null && result.newTotalCny !== null
                ? cnyText(result.newTotalCny - result.oldTotalCny)
                : "—"}
            </dd>
          </div>
        </dl>
      )}
      {result && !aborted && !result.applied && result.rowCount === 0 && (
        <p className="field-hint">这个范围内没有用量记录，无需重算。</p>
      )}
      {result && !aborted && !result.applied && result.rowCount > 0 && (
        <p className="field-hint">这只是演练，还没有改动任何数据。确认无误后点「确认应用」。</p>
      )}
      {applyNotice && result?.applied && (
        <p className="reprice-done" role="status">
          <StatusMark kind="done" label="已应用" size={16} />
          <span>已按当前单价改写 {result.rowCount} 条记录。</span>
        </p>
      )}

      <div className="reprice-actions">
        <button className="btn" type="button" onClick={onClose} disabled={busy}>
          {state.step === "done" ? "关闭" : "取消"}
        </button>
        <button className="btn" type="button" disabled={busy || !canPreview(state)} onClick={() => void preview()}>
          {state.step === "previewing" ? <LoaderCircle className="spin" size={14} /> : null}
          {state.step === "form" || state.step === "previewing" ? "演练" : "重新演练"}
        </button>
        {canApply(state) || state.step === "applying" ? (
          <button className="btn btn-primary" type="button" disabled={busy} onClick={() => void apply()}>
            {state.step === "applying" ? <LoaderCircle className="spin" size={14} /> : null}
            确认应用
          </button>
        ) : null}
      </div>
    </div>
  );
}
