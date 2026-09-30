/**
 * 四个价格输入框（人民币 / 百万 Token，全部选填）。参考价由目录美元价按配置汇率折算，可修改
 * （docs/rebuild/10c §2.2）。当前值与所选模型的参考价不一致时，在框下给出「参考价 ¥x」与
 * 「使用参考价」——编辑已有配置时选了新模型，**只提示不覆盖**。
 */
import { formatPriceNumber, parsePriceInput, PRICE_FIELDS, type PriceField, type PriceMap } from "@jianti/domain";

/** 字段名 → 错误文案；只认四个价格字段，其余键（如 displayName）忽略。 */
export type PriceFieldErrors = Partial<Record<string, string>>;

const LABELS: Readonly<Record<PriceField, { label: string; placeholder: string }>> = {
  inputPricePerMillion: { label: "输入", placeholder: "选填" },
  outputPricePerMillion: { label: "输出", placeholder: "选填" },
  cachedInputPricePerMillion: { label: "缓存输入", placeholder: "默认按输入价" },
  cachedOutputPricePerMillion: { label: "缓存输出", placeholder: "默认按输出价" },
};

interface PriceFieldsProps {
  values: PriceMap<string>;
  errors: PriceFieldErrors;
  referencePrices: PriceMap<number | null> | null;
  usdToCnyRate: number | null;
  onChange: (field: PriceField, value: string) => void;
  onUseReference: (field: PriceField) => void;
}

function differsFromReference(text: string, reference: number): boolean {
  const parsed = parsePriceInput(text);
  return !parsed.ok || parsed.value === null || Number(formatPriceNumber(parsed.value)) !== Number(formatPriceNumber(reference));
}

export function PriceFields({ values, errors, referencePrices, usdToCnyRate, onChange, onUseReference }: PriceFieldsProps) {
  return (
    <div className="price-editor">
      <div>
        <strong>Token 价格</strong>
        <span>元 / 百万 Token · 选填</span>
      </div>
      {usdToCnyRate !== null && (
        <p className="price-reference-note">参考价（按 1 美元≈¥{formatPriceNumber(usdToCnyRate)} 折算，可修改）</p>
      )}
      <div className="price-fields">
        {PRICE_FIELDS.map((field) => {
          const { label, placeholder } = LABELS[field];
          const error = errors[field];
          const reference = referencePrices?.[field] ?? null;
          const showReference = reference !== null && differsFromReference(values[field], reference);
          return (
            <div className="price-field" key={field}>
              <label>
                <span>{label}</span>
                <div>
                  <b>¥</b>
                  <input
                    type="number"
                    name={field}
                    min="0"
                    step="any"
                    inputMode="decimal"
                    value={values[field]}
                    placeholder={placeholder}
                    aria-label={`${label}价格（元 / 百万 Token）`}
                    aria-invalid={error ? true : undefined}
                    onChange={(event) => onChange(field, event.target.value)}
                  />
                </div>
              </label>
              {error && <small className="field-error">{error}</small>}
              {showReference && (
                <small className="price-reference">
                  参考价 ¥{formatPriceNumber(reference)}
                  <button type="button" className="price-reference-use" onClick={() => onUseReference(field)}>
                    使用参考价
                  </button>
                </small>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}
