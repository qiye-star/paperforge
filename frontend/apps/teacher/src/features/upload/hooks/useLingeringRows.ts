/**
 * 09c §6.6：状态变了、不再属于当前页签的行先留 1 秒（StatusMark 换形 + 行轻闪让老师看见变化），再收起离开。
 * 只对「上一次提交时匹配、这一次不再匹配」的行生效；切换页签本身不触发（调用方在换页签时换 key 重挂）。
 *
 * 记账口径：`prevMatched` 记的是上一次**匹配**的行（不是显示着的行）——否则多留的那一行到期后仍在
 * 「上次显示过」里，会被当成又一次离开，永远走不掉。计时器放在 ref 里、只在卸载时清，不随 effect
 * 依赖变化而取消（加进 lingering 那一次重渲染会改变 leaving，不能因此把 1 秒计时器撤掉）。
 */
import { useEffect, useRef, useState } from "react";

const SEP = "\u0000";

function splitKeys(signature: string): string[] {
  return signature ? signature.split(SEP) : [];
}

export function useLingeringRows<T>(rows: readonly T[], matches: (row: T) => boolean, keyOf: (row: T) => string, delayMs = 1000): T[] {
  const prevMatched = useRef<ReadonlySet<string>>(new Set());
  const timers = useRef(new Map<string, number>());
  const [lingering, setLingering] = useState<ReadonlySet<string>>(() => new Set());

  const matchedKeys: string[] = [];
  const leaving: string[] = [];
  for (const row of rows) {
    const key = keyOf(row);
    if (matches(row)) matchedKeys.push(key);
    // 只读上一次提交的记账，渲染期不写 ref。
    else if (prevMatched.current.has(key)) leaving.push(key);
  }
  const keep = new Set([...lingering, ...leaving]);
  const visible = rows.filter((row) => matches(row) || keep.has(keyOf(row)));

  const matchedSignature = matchedKeys.join(SEP);
  const leavingSignature = leaving.join(SEP);

  useEffect(() => {
    prevMatched.current = new Set(splitKeys(matchedSignature));
  }, [matchedSignature]);

  useEffect(() => {
    const keys = splitKeys(leavingSignature);
    if (keys.length === 0) return;
    setLingering((current) => (keys.every((key) => current.has(key)) ? current : new Set([...current, ...keys])));
    for (const key of keys) {
      if (timers.current.has(key)) continue;
      const timer = window.setTimeout(() => {
        timers.current.delete(key);
        setLingering((current) => {
          if (!current.has(key)) return current;
          const next = new Set(current);
          next.delete(key);
          return next;
        });
      }, delayMs);
      timers.current.set(key, timer);
    }
  }, [leavingSignature, delayMs]);

  useEffect(() => {
    const pending = timers.current;
    return () => {
      for (const timer of pending.values()) window.clearTimeout(timer);
      pending.clear();
    };
  }, []);

  return visible;
}
