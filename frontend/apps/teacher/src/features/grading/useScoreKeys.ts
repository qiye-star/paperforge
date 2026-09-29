/**
 * 数字键打分（批改台追加需求 2）：只有键盘当前卡片（`active`，J/K 移到的那一份）的给分栏挂监听。
 *
 * - `0`~`9`：选对应分数（两位数规则见 `gradingModel.ts::stepDigit`：先按 1 再按 0，600ms 内算 10）。
 * - `.` 或 `h`（大小写都认）：切换半分。
 * - 放行规则与 J/K/Enter 相同（`isForeignKeyEvent`）：输入框里、模态层里、带修饰键（含 Shift）一律不拦。
 * - 按住不放的自动连发不算；卡片失去「当前」或被禁用时丢掉待定的第一位。
 */
import { useEffect, useRef } from "react";

import { DIGIT_CHORD_MS, stepDigit } from "./gradingModel";
import { isForeignKeyEvent } from "./useGradingKeys";

export interface ScoreKeysOptions {
  enabled: boolean;
  maxScore: number;
  /** 选定了一个整数（半分由调用方叠加）。 */
  onPick: (integer: number) => void;
  onToggleHalf: () => void;
}

export function useScoreKeys(options: ScoreKeysOptions): void {
  const ref = useRef(options);
  useEffect(() => {
    ref.current = options;
  });

  const { enabled } = options;
  useEffect(() => {
    if (!enabled) return undefined;
    let pending: number | null = null;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const clearTimer = () => {
      if (timer !== null) clearTimeout(timer);
      timer = null;
    };

    const onKeyDown = (event: KeyboardEvent) => {
      if (isForeignKeyEvent(event) || event.repeat) return;
      const key = event.key;
      if (key === "." || key === "h" || key === "H") {
        event.preventDefault();
        ref.current.onToggleHalf();
        return;
      }
      if (!/^[0-9]$/.test(key)) return;
      event.preventDefault();
      clearTimer();
      const step = stepDigit(pending, Number(key), ref.current.maxScore);
      pending = step.pending;
      if (step.commit !== null) ref.current.onPick(step.commit);
      if (pending !== null) {
        timer = setTimeout(() => {
          timer = null;
          const value = pending;
          pending = null;
          if (value !== null) ref.current.onPick(value);
        }, DIGIT_CHORD_MS);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      clearTimer();
    };
  }, [enabled]);
}
