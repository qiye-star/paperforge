/**
 * 组卷中栏的实时预览（Task 12，照 J-Builder 中栏）：`fromDraft` + `buildPaperSheetModel` → `PaperSheet`。
 *
 * - 「学生卷 / 解析卷」只切预览（学生卷的答案由模型剥掉，R12 第二道闸）；
 * - 缩放 50% / 75% / 100%：`transform: scale()` 包一层，外层按缩放后的尺寸占位（否则滚动区按原尺寸算）；
 * - `ResizeObserver` 量 `.paper-sheet` 的高度 → 按「页高 − 上下边距」画第 2 页起的分页参考线，显示「A4 · 单栏 · 约 N 页」（R14）；
 * - `selection`（R24）：点题 = 选中，选中题块里渲染 `ItemToolbar`；选中变化时把那道题滚进视野。
 */
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { buildPaperSheetModel, effectiveStyle, pageSizeMm, resolvePreset, type SheetVariant } from "@jianti/domain";

import type { BankQuestion } from "@jianti/api-client";

import { PX_PER_MM, pageGuides } from "./builderModel";
import { PaperSheet } from "./PaperSheet";
import type { PaperDraft } from "./paperReducer";
import { fromDraft } from "./sheetInputs";

const ZOOMS = [0.5, 0.75, 1] as const;

export interface PaperPreviewProps {
  draft: Pick<PaperDraft, "title" | "subtitle" | "settings" | "items" | "selectedQuestionId" | "presets">;
  questions: Record<string, BankQuestion>;
  onSelect: (id: string) => void;
  renderToolbar: (id: string) => ReactNode;
}

export function PaperPreview({ draft, questions, onSelect, renderToolbar }: PaperPreviewProps) {
  const [variant, setVariant] = useState<SheetVariant>("student");
  const [zoomIndex, setZoomIndex] = useState(1);
  const zoom = ZOOMS[zoomIndex]!;
  const scaleRef = useRef<HTMLDivElement>(null);
  const [sheetSize, setSheetSize] = useState({ width: 0, height: 0 });

  const { title, subtitle, settings, items, selectedQuestionId, presets } = draft;
  // 按试卷记录的预设版本排版（阶段 14 D3）；没拉到 / 拉取失败 = 内置 v1。
  const preset = useMemo(
    () => resolvePreset(settings.presetKey, settings.presetVersion, presets),
    [settings.presetKey, settings.presetVersion, presets],
  );
  const model = useMemo(
    () => buildPaperSheetModel({ title, subtitle, settings, ...fromDraft(items, questions), variant, preset }),
    [title, subtitle, settings, items, questions, variant, preset],
  );
  const style = effectiveStyle(settings, preset);
  const [pageWidthMm, pageHeightMm] = pageSizeMm(style);

  useLayoutEffect(() => {
    const sheet = scaleRef.current?.querySelector<HTMLElement>(".paper-sheet");
    if (!sheet) return;
    const measure = () => setSheetSize({ width: sheet.offsetWidth, height: sheet.offsetHeight });
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(sheet);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    if (!selectedQuestionId) return;
    const block = scaleRef.current?.querySelector<HTMLElement>(".paper-question.is-selected");
    if (block && typeof block.scrollIntoView === "function") block.scrollIntoView({ block: "nearest", behavior: "smooth" });
  }, [selectedQuestionId]);

  const { pages, guides } = pageGuides(sheetSize.height, {
    pageHeightMm,
    marginTopMm: style.marginTop,
    marginBottomMm: style.marginBottom,
  });
  // 量到之前按纸张尺寸占位（测试环境 / 首帧没有布局）。
  const width = sheetSize.width || pageWidthMm * PX_PER_MM;
  const height = sheetSize.height || pageHeightMm * PX_PER_MM;

  return (
    <section className="pb-card pb-preview" aria-label="试卷预览">
      <div className="pb-card-head pb-preview-head">
        <b>预览</b>
        <span className="pb-hint pb-preview-pages">
          {style.pageSize} · {settings.columns === 2 ? "双栏" : "单栏"} · 约 {pages} 页
        </span>
        <div className="pb-seg pb-variant" role="group" aria-label="预览哪一份">
          <button type="button" aria-pressed={variant === "student"} onClick={() => setVariant("student")}>
            学生卷
          </button>
          <button type="button" aria-pressed={variant === "answers"} onClick={() => setVariant("answers")}>
            解析卷
          </button>
        </div>
        <span className="pb-zoom">
          <button
            type="button"
            className="btn pb-btn-xs"
            aria-label="缩小"
            disabled={zoomIndex === 0}
            onClick={() => setZoomIndex((index) => Math.max(0, index - 1))}
          >
            −
          </button>
          <span className="pb-zoom-value">{Math.round(zoom * 100)}%</span>
          <button
            type="button"
            className="btn pb-btn-xs"
            aria-label="放大"
            disabled={zoomIndex === ZOOMS.length - 1}
            onClick={() => setZoomIndex((index) => Math.min(ZOOMS.length - 1, index + 1))}
          >
            +
          </button>
        </span>
      </div>
      <div className="pb-preview-stage">
        <div className="pb-preview-frame" style={{ width: width * zoom, height: height * zoom }}>
          <div className="pb-preview-scale" ref={scaleRef} style={{ transform: `scale(${zoom})` }}>
            <PaperSheet model={model} selection={{ selectedQuestionId, onSelect, renderToolbar }} />
            {guides.map((guide) => (
              <div key={guide.page} className="paper-page-guide" style={{ top: guide.top }}>
                <span>第 {guide.page} 页</span>
              </div>
            ))}
          </div>
        </div>
      </div>
    </section>
  );
}
