/**
 * 新增向导第 3 步：从拉到的模型里选一个，或直接手填模型 ID（docs/rebuild/10c §2.2）。
 *
 * - 「仅显示支持看图的模型」默认勾选，只隐藏 `vision === false`；`vision === null`（目录里查不到）
 *   照常显示并标「未确认看图」——把它藏起来会让新模型永远选不到。
 * - 服务商列表可能上千条，匹配结果最多渲染 200 条，其余提示用搜索缩小范围。
 * - `listed === false` 时 `items` 是目录建议，顶部说清拉取失败的原因。
 */
import { useId, useMemo, useState } from "react";
import { AlertTriangle, Search } from "lucide-react";

import { contextWindowText, discoveryWarningMessage, formatPriceNumber } from "@jianti/domain";

/** 发现到的模型的展示字段（结构与 api-client 的 `DiscoveredModel` 兼容，本包不 import api-client）。 */
export interface PickerModel {
  id: string;
  displayName: string | null;
  vision: boolean | null;
  reasoning: boolean | null;
  contextWindow: number | null;
  inputPriceCny: number | null;
  outputPriceCny: number | null;
}

export interface PickerDiscovery<M extends PickerModel> {
  listed: boolean;
  warningCode: string | null;
  items: readonly M[];
}

export const MODEL_RENDER_CAP = 200;

interface ModelPickerProps<M extends PickerModel> {
  result: PickerDiscovery<M> | null;
  modelId: string;
  modelIdError?: string;
  onSelect: (model: M) => void;
  onModelIdChange: (value: string) => void;
}

function matchesQuery(model: PickerModel, query: string): boolean {
  if (!query) return true;
  return model.id.toLowerCase().includes(query) || (model.displayName ?? "").toLowerCase().includes(query);
}

function referencePriceText(model: PickerModel): string | null {
  const parts: string[] = [];
  if (model.inputPriceCny !== null) parts.push(`输入 ¥${formatPriceNumber(model.inputPriceCny)}`);
  if (model.outputPriceCny !== null) parts.push(`输出 ¥${formatPriceNumber(model.outputPriceCny)}`);
  return parts.length > 0 ? `参考价 ${parts.join(" · ")} / 百万 Token` : null;
}

export function ModelPicker<M extends PickerModel>({
  result,
  modelId,
  modelIdError,
  onSelect,
  onModelIdChange,
}: ModelPickerProps<M>) {
  const [query, setQuery] = useState("");
  const [visionOnly, setVisionOnly] = useState(true);
  const manualId = useId();

  const items = useMemo(() => result?.items ?? [], [result]);
  const matches = useMemo(() => {
    const needle = query.trim().toLowerCase();
    return items.filter((model) => (!visionOnly || model.vision !== false) && matchesQuery(model, needle));
  }, [items, query, visionOnly]);
  const shown = matches.slice(0, MODEL_RENDER_CAP);
  const hiddenByCap = matches.length - shown.length;

  const warning = result !== null && (!result.listed || result.warningCode !== null);
  const trimmedId = modelId.trim();

  return (
    <div className="model-picker">
      {result === null && (
        <p className="field-hint">点「获取模型列表」从服务商拉取可用模型，也可以直接在下方手填模型 ID。</p>
      )}

      {warning && result && (
        <div className="model-discovery-warning" role="status">
          <AlertTriangle size={14} />
          <span>
            {discoveryWarningMessage(result.warningCode)}。
            {items.length > 0
              ? "下面是模型目录里的常用模型建议，也可以直接手填模型 ID。"
              : "可以直接在下方手填模型 ID。"}
          </span>
        </div>
      )}
      {result && !warning && (
        <p className="field-hint">已从服务商拉取 {items.length} 个模型。</p>
      )}

      {result && items.length > 0 && (
        <>
          <div className="model-picker-toolbar">
            <label className="model-picker-search">
              <Search size={13} aria-hidden="true" />
              <input
                type="search"
                value={query}
                placeholder="搜索模型名称或 ID"
                aria-label="搜索模型"
                onChange={(event) => setQuery(event.target.value)}
                onKeyDown={(event) => {
                  // 搜索框在编辑器 <form> 里，回车不该触发保存。
                  if (event.key === "Enter") event.preventDefault();
                }}
              />
            </label>
            <label className="model-check">
              <input
                type="checkbox"
                name="visionOnly"
                checked={visionOnly}
                onChange={(event) => setVisionOnly(event.target.checked)}
              />
              <span>仅显示支持看图的模型</span>
            </label>
            <span className="model-picker-count">
              显示 {matches.length} / 共 {items.length}
            </span>
          </div>

          {matches.length === 0 ? (
            <p className="model-picker-empty">
              没有符合条件的模型{visionOnly ? "，可以取消「仅显示支持看图的模型」再看看" : ""}。
            </p>
          ) : (
            <ul className="model-picker-list" aria-label="可选模型">
              {shown.map((model) => {
                const selected = model.id === trimmedId;
                const price = referencePriceText(model);
                return (
                  <li key={model.id}>
                    <button
                      type="button"
                      className={`model-picker-item${selected ? " selected" : ""}`}
                      aria-pressed={selected}
                      data-model-id={model.id}
                      onClick={() => onSelect(model)}
                    >
                      <span className="model-picker-name">
                        <strong>{model.displayName || model.id}</strong>
                        {model.displayName && model.displayName !== model.id && <small>{model.id}</small>}
                      </span>
                      <span className="model-picker-badges">
                        {model.vision === true && <span className="pill green">看图</span>}
                        {model.vision === null && <span className="pill gray">未确认看图</span>}
                        {model.vision === false && <span className="pill orange">不支持看图</span>}
                        {model.reasoning === true && <span className="pill gray">推理</span>}
                        {model.contextWindow !== null && (
                          <span className="pill gray">上下文 {contextWindowText(model.contextWindow)}</span>
                        )}
                      </span>
                      {price && <small className="model-picker-price">{price}</small>}
                    </button>
                  </li>
                );
              })}
            </ul>
          )}
          {hiddenByCap > 0 && (
            <p className="field-hint">还有 {hiddenByCap} 个模型没有显示，请输入关键字缩小范围。</p>
          )}
        </>
      )}

      <label className="model-picker-manual" htmlFor={manualId}>
        <span>模型 ID</span>
        <input
          id={manualId}
          name="model"
          value={modelId}
          placeholder="例如 gpt-4o，可直接手填"
          autoComplete="off"
          spellCheck={false}
          aria-invalid={modelIdError ? true : undefined}
          onChange={(event) => onModelIdChange(event.target.value)}
        />
        {modelIdError && <small className="field-error">{modelIdError}</small>}
      </label>
    </div>
  );
}
