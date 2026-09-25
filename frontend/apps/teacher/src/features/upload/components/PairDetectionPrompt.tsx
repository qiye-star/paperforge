/**
 * 试卷 / 答案卷配对提示——文案**逐字照抄** docs/rebuild/10 §1.3b（除组数外），默认选中
 * 「只导入答案卷（推荐）」。
 *
 * 纯展示：配对检测在 `usePairDetection`，选择状态在 `UploadPage`（每次拖拽/选择都重跑检测，
 * 所以选择也跟着当前批次走，不是一个全局持久化设置——docs/plan/10 §2.4）。
 */
import type { PaperAnswerGroup } from "@jianti/domain";

import { DEFAULT_PAIR_CHOICE, type PairChoice } from "../lib/fileSelection";

/**
 * §1.3b 的三行选项，逐字。顺序即界面顺序（第一项是默认项，也是规格里的 `●`）。
 * 导出给测试断言"默认 = 只导入答案卷（推荐）"用。
 */
export const PAIR_CHOICE_OPTIONS: ReadonlyArray<{ value: PairChoice; label: string }> = [
  { value: "answers", label: "只导入答案卷（推荐）" },
  { value: "papers", label: "只导入试卷" },
  { value: "both", label: "两份都导入（题库会出现重复题）" },
];

export { DEFAULT_PAIR_CHOICE };

interface PairDetectionPromptProps {
  groups: readonly PaperAnswerGroup[];
  choice: PairChoice;
  onChoiceChange: (choice: PairChoice) => void;
}

export function PairDetectionPrompt({ groups, choice, onChoiceChange }: PairDetectionPromptProps) {
  return (
    <section className="upload-pair-prompt" aria-label="试卷答案配对">
      <p className="upload-pair-prompt-count">
        检测到 {groups.length} 组配对文件（试卷 / 答案）。
      </p>
      <p className="upload-pair-prompt-hint">答案卷通常包含试卷的全部题目，另有答案与解析。</p>
      <div className="upload-pair-prompt-options" role="radiogroup" aria-label="配对导入方式">
        {PAIR_CHOICE_OPTIONS.map((option) => (
          <label
            key={option.value}
            className={
              option.value === choice
                ? "upload-pair-prompt-option selected"
                : "upload-pair-prompt-option"
            }
          >
            <input
              type="radio"
              name="upload-pair-choice"
              value={option.value}
              checked={option.value === choice}
              onChange={() => onChoiceChange(option.value)}
            />
            <span>{option.label}</span>
          </label>
        ))}
      </div>
    </section>
  );
}
