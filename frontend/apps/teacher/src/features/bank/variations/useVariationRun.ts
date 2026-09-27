/**
 * 变式生成的一次会话（Task 16 brief）：把 `variationRunMachine` 接到 api-client 上。
 *
 * - `start(params)`：发同步 POST `generateVariations`（不自动重试，R1），**同时**用
 *   `useQuery(qk.variationRunByKey(key), refetchInterval 1500, enabled: phase === "running")` 按幂等键轮询，
 *   把轮询到的真实阶段喂给状态机（进度条的当前步就来自这里）。轮询的每一次结果都带着它的键派发 `POLLED`
 *   （在 `queryFn` 里派发：`null → null` 这种数据没变的轮询也要算上，数据变化的 effect 看不到它）；
 *   轮询本身出错（断网、网关）当成「还没看到运行」处理。`networkMode: "always"`：浏览器报离线时 TanStack 默认会把
 *   `queryFn` 挂起，轮询就一次都不发了；`refetchIntervalInBackground`：切到别的标签页也照常轮询，免得「30 s 没看到
 *   运行」只是因为页面在后台。
 * - POST 网络失败后每秒派发一次 `TICK`：网络中断按时间判定（一次失败的轮询要走 `http.ts` 的 GET 重试，约 7.5 s；
 *   离线时可能一次都回不来），不靠轮询次数；计时器停顿过（后台节流 / 冻结 / 休眠）之后的第一下不下结论，见状态机。
 *   时间一律用单调时钟 `performance.now()`。
 * - `accept()`：`useAcceptVariationCandidates`（它自己失效 `["bank"]`/`["questions"]`）。
 * - `discard()`：`useDiscardVariationRun`；成功后、以及运行已经不在等待处理（`variation_run_state_conflict`：
 *   别处已采用 / 放弃；`not_found`）时都把这次运行的缓存移除（`qk.variationRun(runId)` / `qk.variationRunByKey(key)`），
 *   免得之后再读到一份过期的非 cancelled 运行。
 * - `checkReplayBeforeClose()`（final-review-D M3，残留轮收紧为有界）：教师在 `pendingReplay`
 *   （网络中断、保留了键）时点关闭——这个键可能已经在服务端跑完了。先做**一次**
 *   `fetchVariationRunByKey(key, { signal, maxAttempts: 1 })`（不是重新走轮询的 `useQuery`，也不是
 *   `http.ts` 默认的 5 次退避重试——断网时那会让每个控件锁住 7.5 s 以上却没有任何反馈）：自己起一个
 *   `AbortController`，`REPLAY_CHECK_TIMEOUT_MS`（约 5 s）后 abort，半开连接不会把 `checkingReplay`
 *   锁死。`awaiting_teacher` 就分发 `REPLAY_RESUMED` 转去审阅，还在跑就分发同一个事件回到
 *   `running`（看门狗接管）；两种都返回 `true`（调用方不要关闭）。查不到、状态是终态、超时、或请求
 *   本身失败，返回 `false`——调用方按原来的样子关闭（`reset()` 换新键 + `onClose()`）。
 */
import { useEffect, useReducer, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";

import {
  ApiError,
  fetchVariationRunByKey,
  generateVariations,
  invalidateBankAndQuestions,
  qk,
  useAcceptVariationCandidates,
  useDiscardVariationRun,
  type GenerateVariationsRequest,
  type VariationAcceptOut,
  type VariationRunOut,
} from "@jianti/api-client";

import { describeBankError } from "../bankErrors";
import {
  POLL_INTERVAL_MS,
  REPLAY_CHECK_TIMEOUT_MS,
  errorCodeOf,
  initialVariationRunState,
  isRunInProgress,
  NETWORK_TICK_MS,
  newIdempotencyKey,
  postErrorEvent,
  variationRunReducer,
  type VariationRunState,
} from "./variationRunMachine";

/**
 * 看门狗的时钟：单调时钟（`performance.now()`），只比相对差值——系统改时间 / 校时让墙钟跳变，不能影响网络中断的判定。
 */
function monotonicNow(): number {
  return performance.now();
}

/** 对话框表单交给 `start()` 的参数（幂等键由状态机提供）。 */
export type VariationParams = Omit<GenerateVariationsRequest, "idempotencyKey">;

/** `discard()` 的结果：放弃成功 / 运行已经不在等待处理（没有可放弃的了）/ 失败（错误已记下）/ 当前不能放弃。 */
export type DiscardOutcome = "discarded" | "gone" | "failed" | "ignored";

/** 运行已经不在等待教师处理：放弃不了，也没有需要放弃的了。 */
const RUN_GONE_CODES: ReadonlySet<string> = new Set(["variation_run_state_conflict", "not_found"]);

export interface VariationRunController {
  state: VariationRunState;
  discarding: boolean;
  discardError: string | null;
  start: (params: VariationParams) => void;
  toggle: (candidateId: string) => void;
  /** 成功 → 采用回执；失败（错误进状态机）或当前不能采用 → `null`。 */
  accept: () => Promise<VariationAcceptOut | null>;
  discard: () => Promise<DiscardOutcome>;
  reset: () => void;
  /**
   * 待重放（`pendingReplay`）时关闭前的最后一次确认：`true` = 已经处理（转去审阅，或回到运行中
   * 让看门狗接管），调用方不要再关闭；`false` = 没有可等的了（终态/查不到/请求失败），调用方按
   * 原来的样子关闭。不在 `pendingReplay` 时直接返回 `false`（不适用）。
   */
  checkReplayBeforeClose: () => Promise<boolean>;
}

export function useVariationRun(questionId: string): VariationRunController {
  const [state, dispatch] = useReducer(variationRunReducer, undefined, () => initialVariationRunState(newIdempotencyKey()));
  const queryClient = useQueryClient();
  const acceptMutation = useAcceptVariationCandidates();
  const discardMutation = useDiscardVariationRun();
  const [discarding, setDiscarding] = useState(false);
  const [discardError, setDiscardError] = useState<string | null>(null);

  const polling = state.phase === "running";
  const pollKey = state.key;
  useQuery({
    queryKey: qk.variationRunByKey(pollKey),
    queryFn: async (): Promise<VariationRunOut | null> => {
      let run: VariationRunOut | null = null;
      try {
        run = await fetchVariationRunByKey(pollKey);
      } catch {
        run = null;
      }
      dispatch({ type: "POLLED", key: pollKey, run, nextKey: newIdempotencyKey(), now: monotonicNow() });
      return run;
    },
    enabled: polling,
    refetchInterval: polling ? POLL_INTERVAL_MS : false,
    refetchIntervalInBackground: true,
    networkMode: "always",
    staleTime: 0,
    retry: false,
  });

  // POST 网络失败后按秒计时（轮询慢或发不出去时也照样到点判网络中断）。
  const watchingNetwork = polling && state.networkErrorAt !== null;
  useEffect(() => {
    if (!watchingNetwork) return;
    const timer = setInterval(() => dispatch({ type: "TICK", now: monotonicNow() }), NETWORK_TICK_MS);
    return () => clearInterval(timer);
  }, [watchingNetwork]);

  function forgetRun(runId: string, key: string) {
    queryClient.removeQueries({ queryKey: qk.variationRun(runId), exact: true });
    queryClient.removeQueries({ queryKey: qk.variationRunByKey(key), exact: true });
  }

  function start(params: VariationParams) {
    if (state.phase !== "editing" && state.phase !== "failed") return;
    const requestKey = state.key;
    dispatch({ type: "START" });
    generateVariations(questionId, { ...params, idempotencyKey: requestKey }).then(
      ({ run }) => dispatch({ type: "POST_OK", key: requestKey, run }),
      (error: unknown) => dispatch(postErrorEvent(error, requestKey, newIdempotencyKey(), monotonicNow())),
    );
  }

  async function accept(): Promise<VariationAcceptOut | null> {
    if (state.phase !== "reviewing" || !state.run || state.selected.length === 0 || discarding) return null;
    const { runId } = state.run;
    const key = state.key;
    const candidateIds = state.selected;
    setDiscardError(null);
    dispatch({ type: "ACCEPT" });
    try {
      const result = await acceptMutation.mutateAsync({ runId, candidateIds });
      forgetRun(runId, key);
      dispatch({ type: "ACCEPTED" });
      return result;
    } catch (error) {
      dispatch({ type: "ACCEPT_FAILED", code: errorCodeOf(error), message: describeBankError(error) });
      return null;
    }
  }

  async function discard(): Promise<DiscardOutcome> {
    if (state.phase !== "reviewing" || !state.run || discarding) return "ignored";
    const { runId } = state.run;
    const key = state.key;
    setDiscarding(true);
    setDiscardError(null);
    try {
      await discardMutation.mutateAsync(runId);
      forgetRun(runId, key);
      return "discarded";
    } catch (error) {
      if (error instanceof ApiError && RUN_GONE_CODES.has(error.code)) {
        // 别处已经采用或放弃了这批：没有可放弃的了；可能多了新题，题库照常失效一次。
        forgetRun(runId, key);
        invalidateBankAndQuestions(queryClient);
        return "gone";
      }
      setDiscardError(describeBankError(error));
      return "failed";
    } finally {
      setDiscarding(false);
    }
  }

  async function checkReplayBeforeClose(): Promise<boolean> {
    if (state.phase !== "failed" || !state.pendingReplay) return false;
    const key = state.key;
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), REPLAY_CHECK_TIMEOUT_MS);
    let run: VariationRunOut | null = null;
    try {
      // 一次尝试、不重试（`maxAttempts: 1`）：断网时也只等最多 `REPLAY_CHECK_TIMEOUT_MS`，
      // 不会叠上 `http.ts` 默认的 5 次退避（那会让关闭锁住 7.5 s 以上却没有任何反馈）。
      run = await fetchVariationRunByKey(key, { signal: controller.signal, maxAttempts: 1 });
    } catch {
      // 超时（abort）、半开连接、或其余请求失败：都当作「查不到」，交给调用方按今天的样子关闭。
      run = null;
    } finally {
      clearTimeout(timeout);
    }
    if (run && (run.status === "awaiting_teacher" || isRunInProgress(run.status))) {
      dispatch({ type: "REPLAY_RESUMED", key, run, now: monotonicNow() });
      return true;
    }
    return false;
  }

  return {
    state,
    discarding,
    discardError,
    start,
    toggle: (candidateId) => dispatch({ type: "TOGGLE", candidateId }),
    accept,
    discard,
    reset: () => dispatch({ type: "RESET", nextKey: newIdempotencyKey() }),
    checkReplayBeforeClose,
  };
}
