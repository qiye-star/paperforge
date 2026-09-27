/**
 * 左栏「题图绑定」—— docs/rebuild/10e §八.2.1（教师验收反馈：「还没绑定的图在左边找不到」）。
 *
 * 题目列表上方的一段折叠块：标题「题图绑定」+ 待绑定数；按页列出本卷**全部**待绑定图片——
 *
 * - 待绑定（橙）：「第 12 页 · 待绑定」
 * - 已绑定（蓝）：「第 12 页 → 第 11、12 题」，绑成共用材料的图行尾再标「共用材料」
 * - 已忽略（灰）：「第 12 页 · 已忽略」
 *
 * 点一条＝`onSelect`（容器传 `revealLooseImage`：舞台滚到那张图并高亮 + 右栏打开它的绑定面板）。本卷没有待绑定图片时
 * 整段不渲染。
 *
 * 默认展开的条件是「还有待绑定的」；面板从别处打开（页面上点框、漏题检查条）时自己展开，并把那一行滚进可见区
 * （与题目列表的反向同步同一个规则，`block: "nearest"`，已可见时不动）。
 *
 * 纯展示：行数据由 `looseImageRailItems`（`reviewMachine.ts`）从数据侧 state 算好传进来——拖拽帧里数据侧不变，
 * 这里跟着题目列表一起被 memo 跳过。测试钩子是 `data-loose-rail*`，**不**复用题目列表的 `data-question-id` /
 * `data-material-head`（列表的反向同步按它们找元素）。
 */

import { useEffect, useRef } from "react";

import { Disclosure } from "./Disclosure";
import type { LooseImageRailItem } from "./reviewMachine";

export interface LooseImageRailProps {
  items: readonly LooseImageRailItem[];
  /** 打开了绑定面板的那张（行加亮）。 */
  selectedLooseImageId: string | null;
  onSelect: (looseImageId: string) => void;
}

function detailOf({ image, targetLabel }: LooseImageRailItem): string {
  if (image.status === "pending") return "· 待绑定";
  if (image.status === "ignored") return "· 已忽略";
  return `→ ${targetLabel ?? "已绑定"}`;
}

export function LooseImageRail({ items, selectedLooseImageId, onSelect }: LooseImageRailProps) {
  const listRef = useRef<HTMLUListElement>(null);
  const pending = items.filter((item) => item.image.status === "pending").length;
  const selectedHere = items.some((item) => item.image.id === selectedLooseImageId) ? selectedLooseImageId : null;

  // 反向同步：面板从页面 / 检查条打开时，把这一行滚进左栏可见区。
  useEffect(() => {
    if (!selectedHere) return;
    const row = Array.from(listRef.current?.querySelectorAll<HTMLElement>("[data-loose-rail-item]") ?? []).find(
      (element) => element.dataset.looseRailItem === selectedHere,
    );
    if (row && typeof row.scrollIntoView === "function") row.scrollIntoView({ block: "nearest" });
  }, [selectedHere]);

  if (items.length === 0) return null;

  return (
    <Disclosure
      className="loose-rail"
      dataKey="loose-rail"
      initialOpen={pending > 0}
      revealKey={selectedHere}
      summary={
        <>
          <span>题图绑定</span>
          <b
            className={`loose-rail-count${pending === 0 ? " clear" : ""}`}
            data-loose-rail-pending={pending}
            title={pending === 0 ? "全部图片都已处理" : `还有 ${pending} 张图片待绑定`}
          >
            {pending}
          </b>
        </>
      }
    >
      <ul className="loose-rail-list" ref={listRef} aria-label="本卷待绑定图片">
        {items.map((item) => {
          const { image, viaMaterial } = item;
          const active = image.id === selectedLooseImageId;
          return (
            <li key={image.id}>
              <button
                type="button"
                className={`loose-rail-item status-${image.status}${active ? " active" : ""}`}
                data-loose-rail-item={image.id}
                data-loose-rail-status={image.status}
                aria-current={active ? "true" : undefined}
                onClick={() => onSelect(image.id)}
              >
                <b>第 {image.pageNumber} 页</b> <span>{detailOf(item)}</span>
                {viaMaterial ? <em>共用材料</em> : null}
              </button>
            </li>
          );
        })}
      </ul>
    </Disclosure>
  );
}
