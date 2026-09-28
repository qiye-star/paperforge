/**
 * 09c §7.9：知识点。已选的小标签（× 去掉）+ 一个「添加知识点」下拉（本学科目录里还没选的），选中即加入。
 */
import { X } from "lucide-react";
import { Select } from "@jianti/ui";

export function TagPicker({ value, catalog, onChange, labelledBy }: { value: readonly string[]; catalog: readonly string[]; onChange: (tags: string[]) => void; labelledBy?: string }) {
  const chosen = new Set(value);
  const options = catalog.filter((name) => !chosen.has(name)).map((name) => ({ value: name, label: name }));

  return (
    <div className="tag-edit" role="group" aria-labelledby={labelledBy}>
      {value.map((name) => (
        <span className="qtag" key={name}>
          {name}
          <button type="button" aria-label={`去掉知识点 ${name}`} onClick={() => onChange(value.filter((item) => item !== name))}>
            <X size={12} aria-hidden="true" />
          </button>
        </span>
      ))}
      <Select<string>
        variant="sm"
        value={null}
        placeholder="添加知识点"
        ariaLabel="添加知识点"
        searchable
        options={options}
        disabled={options.length === 0}
        onChange={(name) => onChange([...value, name])}
      />
    </div>
  );
}
