/**
 * 试卷 / 答案卷配对检测的接线——docs/plan/10 §2.4、docs/rebuild/10 §1.3b。
 *
 * **每次拖拽/选择都要重新跑一遍**（不是一个全局持久化设置）：`PairDetectionPrompt` 的默认
 * 单选是「只导入答案卷（推荐）」，所以检测结果必须跟着当前选择走，而不是记住上一次。
 *
 * 检测逻辑本身在 `@jianti/domain` 的 `detectPaperAnswerPairs`（纯函数、零 IO、有完整单测覆盖
 * 标记顺序与分组规则）——这里只做两件事：按文件名的**内容**记忆化，以及把
 * `groups.length > 0` 提成 `hasPairs` 让 UI 少写一次判断。
 */

import { useMemo } from "react";

import {
  detectPaperAnswerPairs,
  type PaperAnswerGroup,
  type PaperAnswerPairing,
} from "@jianti/domain";

/**
 * 记忆化用的分隔符——U+0001，Windows/主流文件系统不允许它出现在文件名里，因此拼串再拆回
 * 是无损的。写成 `String.fromCharCode(1)` 而不是字符串字面量转义，避免源码里出现不可见字符。
 */
const NAME_SEPARATOR = String.fromCharCode(1);

export interface PairDetection {
  groups: PaperAnswerGroup[];
  unpaired: string[];
  /** 只要有一组配对就为 true——`PairDetectionPrompt` 的显示开关。 */
  hasPairs: boolean;
}

/** 文件名列表 → 配对结论。纯函数，UI 之外也可直接调用（测试无需 React）。 */
export function detectSelectionPairs(fileNames: readonly string[]): PairDetection {
  const pairing: PaperAnswerPairing = detectPaperAnswerPairs(fileNames);
  return { groups: pairing.groups, unpaired: pairing.unpaired, hasPairs: pairing.groups.length > 0 };
}

/**
 * 记忆化版本——`fileNames` 的内容变了才重算。
 *
 * 依赖键是文件名按 `NAME_SEPARATOR` 拼成的串，`useMemo` 回调里再拆回数组：调用方常传字面量
 * 数组（如 `[...selected].map((f) => f.name)`），直接拿数组当依赖会每帧重算（结果一样，白费
 * CPU）；用拼接串当依赖既稳定又按内容比较。
 */
export function usePairDetection(fileNames: readonly string[]): PairDetection {
  const key = fileNames.join(NAME_SEPARATOR);
  const names = useMemo(
    // 空选择时 `key === ""`，拆出来是 `[""]`——那不是一份文件，归一成空列表。
    () => (key.length === 0 ? [] : key.split(NAME_SEPARATOR)),
    [key],
  );
  return useMemo(() => detectSelectionPairs(names), [names]);
}
