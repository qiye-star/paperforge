/**
 * 总分与智能补齐（Task 12，照 J-Builder 右栏「总分」卡片，R16）：总分 / 目标分（默认 100，1~1000）+ 进度条 + 说明，
 * 「补齐到 {目标} 分」→ `POST /papers/smart-fill`（无状态：带上当前板块与条目）→ 容器 `applySmartFill`。
 * 候选池、排序与分配全在服务端；这里只把结果翻成三种提示（`smartFillMessage`）。
 */
import { useState } from "react";
import { formatScore, stageLabel, totalScore, type DraftItem, type PaperSettings } from "@jianti/domain";

import { smartFillPaper, type SmartFillResult } from "@jianti/api-client";

import { smartFillMessage } from "./builderModel";
import { describePaperError } from "./paperErrors";

const DEFAULT_TARGET = 100;

export interface SmartFillPanelProps {
  settings: PaperSettings;
  items: DraftItem[];
  onApply: (additions: SmartFillResult["additions"]) => void;
}

function parseTarget(text: string): number | null {
  if (text.trim() === "") return null;
  const value = Number(text);
  if (!Number.isFinite(value) || value < 1 || value > 1000) return null;
  return Math.abs(value * 2 - Math.round(value * 2)) < 1e-9 ? value : null;
}

export function SmartFillPanel({ settings, items, onApply }: SmartFillPanelProps) {
  const [targetText, setTargetText] = useState(String(DEFAULT_TARGET));
  const [pending, setPending] = useState(false);
  const [result, setResult] = useState<{ kind: "ok" | "error"; text: string } | null>(null);
  const target = parseTarget(targetText);
  const total = totalScore(items);
  const progress = target ? Math.min(100, (total / target) * 100) : 0;

  async function fill() {
    if (target === null) return;
    setPending(true);
    setResult(null);
    try {
      const response = await smartFillPaper({
        subject: settings.subject,
        stage: settings.stage,
        targetTotal: target,
        sections: settings.sections.map((section) => ({
          id: section.id,
          acceptedTypes: [...section.acceptedTypes],
          defaultScore: section.defaultScore,
          scoreSequence: [...section.scoreSequence],
        })),
        items: items.map((item) => ({ questionId: item.questionId, sectionId: item.sectionId, score: item.score })),
      });
      onApply(response.additions);
      setResult({
        kind: "ok",
        text: smartFillMessage({ added: response.additions.length, shortfall: response.shortfall, targetTotal: target }),
      });
    } catch (error) {
      setResult({ kind: "error", text: describePaperError(error) });
    } finally {
      setPending(false);
    }
  }

  return (
    <section className="pb-smart-fill" aria-label="总分">
      <div className="pb-block-head">
        <b>总分</b>
        <span className="pb-total">
          <b className="pb-total-value">{formatScore(total)}</b>
          <span className="pb-hint"> / 目标 </span>
          <input
            aria-label="目标总分"
            className={`pb-input pb-target-input${target === null ? " is-invalid" : ""}`}
            type="number"
            min={1}
            max={1000}
            step={0.5}
            aria-invalid={target === null}
            value={targetText}
            onChange={(event) => setTargetText(event.target.value)}
          />
          <span className="pb-hint"> 分</span>
        </span>
      </div>
      <span className="pb-progress" aria-hidden="true">
        <span style={{ width: `${progress}%` }} />
      </span>
      <p className="pb-hint">
        智能补齐只从「{stageLabel(settings.stage)} · {settings.subject}」已入库的题里挑，不会重复已选题；补不满会告诉你差多少分。
      </p>
      <div>
        <button
          type="button"
          className="btn btn-small"
          disabled={pending || target === null || total >= target}
          onClick={() => void fill()}
        >
          {pending ? "正在补齐…" : `补齐到 ${target === null ? "—" : formatScore(target)} 分`}
        </button>
      </div>
      {result ? (
        <p className={`pb-smart-fill-result${result.kind === "error" ? " is-error" : ""}`} role="status">
          {result.text}
        </p>
      ) : null}
    </section>
  );
}
