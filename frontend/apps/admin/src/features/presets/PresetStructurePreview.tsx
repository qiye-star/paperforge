/** 预设的板块结构只读预览：栏数、说明文字、每个板块的题型 / 默认分值。 */
import { typeLabels } from "@jianti/domain";
import type { PresetDefinition } from "@jianti/api-client";

export function PresetStructurePreview({ definition }: { definition: PresetDefinition }) {
  const columns = (definition.style as unknown as Record<string, unknown>).columns;
  return (
    <div className="preset-preview" data-preset-preview aria-label="板块结构预览">
      <p className="preset-preview-meta">
        <span>{typeof columns === "number" ? `${columns} 栏` : "栏数未设置"}</span>
        <span>{definition.compact ? "紧凑排版" : "常规排版"}</span>
        <span>{definition.infoFields.length > 0 ? `考生信息：${definition.infoFields.join("、")}` : "不显示考生信息栏"}</span>
      </p>
      {definition.notice ? <p className="preset-preview-notice">{definition.notice}</p> : null}
      <ol className="preset-preview-sections">
        {definition.sections.map((section) => (
          <li key={section.id} data-preview-section={section.id}>
            <b>{section.title}</b>
            <span>
              {section.acceptedTypes.map((type) => (typeLabels as Record<string, string>)[type] ?? type).join("、")}
              {" · 每题 "}
              {section.defaultScore} 分
              {section.scoreSequence.length > 0 ? ` · 分值序列 ${section.scoreSequence.join("/")}` : ""}
            </span>
          </li>
        ))}
      </ol>
    </div>
  );
}
