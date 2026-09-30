import { Search } from "lucide-react";

import "./adminCommon.css";

export interface SearchBoxProps {
  value: string;
  onChange: (value: string) => void;
  ariaLabel: string;
  placeholder?: string;
  className?: string;
}

/** 筛选栏里的搜索框（32px 高、图标 + 输入，聚焦时主色描边），与租户 / 用户页的搜索框同一外观。 */
export function SearchBox({ value, onChange, ariaLabel, placeholder, className }: SearchBoxProps) {
  return (
    <label className={["admin-search", className].filter(Boolean).join(" ")}>
      <Search size={14} aria-hidden="true" />
      <input type="search" aria-label={ariaLabel} placeholder={placeholder} value={value} onChange={(event) => onChange(event.target.value)} />
    </label>
  );
}
