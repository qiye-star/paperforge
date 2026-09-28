// components/PickedFileList.tsx —— 09c §6.4：选中文件清单。每行图标 · 文件名 · 页数或「按配对跳过」· 移除 ×。
import { AnimatedItem, AnimatedList } from "@jianti/ui";
import { FileText, X } from "lucide-react";

export interface PickedFileListProps {
  files: readonly File[];
  skippedNames: ReadonlySet<string>;
  filteredByPair: boolean;
  pageCounts: ReadonlyMap<File, number | "error">;
  onRemove: (name: string) => void;
  onClear: () => void;
}

/** 移除时右滑淡出（09c §6.7）。 */
const REMOVE_EXIT = { opacity: 0, x: 24 };

export function PickedFileList({ files, skippedNames, filteredByPair, pageCounts, onRemove, onClear }: PickedFileListProps) {
  if (files.length === 0) return null;
  const chosen = files.filter((file) => !skippedNames.has(file.name)).length;
  return (
    <div className="picked">
      <div className="picked-head">
        <span>
          已选择 <b>{chosen}</b> 个文件{filteredByPair ? "（已按配对选择过滤）" : ""}
        </span>
        <button type="button" className="linkish" onClick={onClear}>
          清空
        </button>
      </div>
      <AnimatedList staggerKey="picked" hasData as="ul" className="picked-list">
        {files.map((file, index) => {
          const skipped = skippedNames.has(file.name);
          const pages = pageCounts.get(file);
          return (
            <AnimatedItem key={file.name} as="li" index={index} className={skipped ? "skipped" : undefined} exit={REMOVE_EXIT}>
              <FileText size={16} aria-hidden="true" />
              <span className="fname" title={file.name}>
                {file.name}
              </span>
              <small>{skipped ? "按配对跳过" : pages === undefined ? "读取页数…" : pages === "error" ? "页数未知" : `${pages} 页`}</small>
              <button type="button" className="ui-icon-btn" aria-label={`移除 ${file.name}`} onClick={() => onRemove(file.name)}>
                <X size={14} aria-hidden="true" />
              </button>
            </AnimatedItem>
          );
        })}
      </AnimatedList>
    </div>
  );
}
