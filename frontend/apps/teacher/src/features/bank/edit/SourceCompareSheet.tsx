/**
 * 09c §7.10：原卷对照（编辑面板左边的非模态面板）。页图来自 `GET /documents/{id}/review`（`useDocumentReview`，按文档缓存：
 * 同一份卷的题共用一次请求），题框取这道题的 regions（part = question），与审核台同一套 0~100 百分比坐标，画在同一层 SVG 上。
 * 原卷只读；变式题没有原卷、原卷已移除时各给一个空状态，都不请求审核数据。
 */
import { ChevronLeft, ChevronRight, X } from "lucide-react";
import { m, useReducedMotion } from "motion/react";
import { useEffect, useRef, useState } from "react";
import { Link } from "react-router";

import type { components } from "@jianti/api-client";
import { formatQuestionSource, formatVariationSource, questionSourceDocumentTitle } from "@jianti/domain";
import { EmptyState, SegmentedControl, Sheet, SkeletonRows } from "@jianti/ui";

import { reviewQuestionPath } from "../../review/reviewPaths";
import { useDocumentReview } from "../../review/reviewQueries";
import { findReviewQuestion, firstBoxPage, questionBoxesByPage, type EditCard } from "./sourceRegions";

type QuestionSourceOut = components["schemas"]["QuestionSourceOut"];
type Zoom = "fit" | "zoom";

const ZOOM_OPTIONS = [
  { value: "fit", label: "适应" },
  { value: "zoom", label: "放大 150%" },
] as const;

export interface SourceCompareSheetProps {
  open: boolean;
  onClose: () => void;
  card: EditCard | null;
  /** 当前对照哪一份来源（合并卡片可以切换），缺省 = 主版本 sources[0]。 */
  sourceQuestionId: string | null;
  onSourceChange: (sourceQuestionId: string) => void;
  /** 编辑面板当前宽度（贴在它左边）。 */
  editWidth: number;
}

/** 卡片没有来源行时（少数旧数据）退回这道题自己。 */
function sourcesOf(card: EditCard): QuestionSourceOut[] {
  if (card.sources && card.sources.length > 0) return card.sources;
  return [
    {
      questionId: card.id,
      documentId: card.documentId,
      documentName: card.document.documentName,
      sectionLabel: "",
      number: card.number,
      uploadedAt: "",
      sourceRemoved: card.document.sourceRemoved,
      origin: card.document.origin,
      generatedFrom: null,
      hasAnswer: true,
    },
  ];
}

export function SourceCompareSheet({ open, onClose, card, sourceQuestionId, onSourceChange, editWidth }: SourceCompareSheetProps) {
  const reduce = useReducedMotion();
  const bodyRef = useRef<HTMLDivElement>(null);
  const [zoom, setZoom] = useState<Zoom>("fit");
  const [pageChoice, setPageChoice] = useState<{ key: string; page: number } | null>(null);

  const variation = card ? card.isVariation || card.document.origin === "generated" : false;
  const sources = card && !variation ? sourcesOf(card) : [];
  const source = sources.find((item) => item.questionId === sourceQuestionId) ?? sources[0] ?? null;
  const removed = source?.sourceRemoved ?? false;
  const review = useDocumentReview(open && source && !removed ? source.documentId : "");

  const reviewQuestion = review.data && source ? findReviewQuestion(review.data, source.questionId) : null;
  const pages = review.data ? [...review.data.pages].sort((a, b) => a.pageNumber - b.pageNumber) : [];
  const sourceKey = source ? `${source.documentId}|${source.questionId}` : "";
  const defaultPage = (reviewQuestion ? firstBoxPage(reviewQuestion) : null) ?? pages[0]?.pageNumber ?? 1;
  const page = pageChoice?.key === sourceKey ? pageChoice.page : defaultPage;
  const pageIndex = pages.findIndex((item) => item.pageNumber === page);
  const pageData = pageIndex >= 0 ? pages[pageIndex]! : null;
  const boxes = reviewQuestion ? (questionBoxesByPage(reviewQuestion).get(page) ?? []) : [];
  const firstBox = boxes[0] ?? null;

  function turn(delta: -1 | 1) {
    const next = pages[pageIndex + delta];
    if (next) setPageChoice({ key: sourceKey, page: next.pageNumber });
  }

  // 打开、换题、换页或缩放时，把第一个框滚到台面中间。
  const boxTop = firstBox ? firstBox.y + firstBox.height / 2 : null;
  const boxLeft = firstBox ? firstBox.x : null;
  useEffect(() => {
    const body = bodyRef.current;
    const sheet = body?.querySelector<HTMLElement>(".scan-page");
    if (!body || !sheet || boxTop === null || boxLeft === null || typeof body.scrollTo !== "function") return;
    const top = sheet.offsetTop + (boxTop / 100) * sheet.clientHeight - body.clientHeight / 2;
    const left = zoom === "zoom" ? sheet.offsetLeft + (boxLeft / 100) * sheet.clientWidth - 24 : 0;
    body.scrollTo({ top: Math.max(0, top), left: Math.max(0, left), behavior: reduce ? "auto" : "smooth" });
  }, [sourceKey, page, zoom, boxTop, boxLeft, reduce, pageData?.imageUrl]);

  const documentTitle = source ? questionSourceDocumentTitle(source.documentName) : "";
  const showPager = !variation && !removed && pages.length > 0;
  const subtitle = variation ? "变式题" : source ? (showPager ? `《${documentTitle}》第 ${page} 页` : `《${documentTitle}》`) : "";

  const header = (
    <header className="qs-head">
      <div>
        <h2>原卷</h2>
        <p>{subtitle}</p>
      </div>
      <div className="qs-tools">
        <span className="pg">
          <button type="button" className="ui-icon-btn" aria-label="上一页" disabled={!showPager || pageIndex <= 0} onClick={() => turn(-1)}>
            <ChevronLeft size={16} aria-hidden="true" />
          </button>
          <span className="num">{showPager ? `${page} / ${pages.length}` : "—"}</span>
          <button type="button" className="ui-icon-btn" aria-label="下一页" disabled={!showPager || pageIndex < 0 || pageIndex >= pages.length - 1} onClick={() => turn(1)}>
            <ChevronRight size={16} aria-hidden="true" />
          </button>
        </span>
        <SegmentedControl<Zoom> id="compare-zoom" size="sm" ariaLabel="缩放" value={zoom} onChange={setZoom} options={ZOOM_OPTIONS} />
        <button type="button" className="ui-icon-btn" aria-label="收起原卷对照" onClick={onClose}>
          <X size={16} aria-hidden="true" />
        </button>
      </div>
    </header>
  );

  let content;
  if (!card) content = null;
  else if (variation) content = <EmptyState title="变式题没有原卷" description={formatVariationSource(card.document.documentName)} />;
  else if (!source || removed) content = <EmptyState title="原卷已移除" />;
  else if (review.isError)
    content = (
      <EmptyState
        title="原卷暂时打不开"
        action={
          <button type="button" className="btn btn-sm" onClick={() => void review.refetch()}>
            重试
          </button>
        }
      />
    );
  else if (!review.data) content = <SkeletonRows rows={3} variant="doc" label="正在读取原卷…" />;
  else if (!pageData) content = <EmptyState title="这份原卷没有页图" />;
  else
    content = (
      <m.div
        key={`${sourceKey}|${page}`}
        className={`scan-page${zoom === "zoom" ? " zoom" : ""}`}
        style={{ aspectRatio: `${pageData.width} / ${pageData.height}` }}
        initial={{ opacity: 0 }}
        animate={{ opacity: 1 }}
      >
        <img src={pageData.imageUrl} alt={`《${documentTitle}》第 ${page} 页${firstBox ? `，第 ${source.number} 题已框出` : ""}`} />
        {boxes.length > 0 ? (
          <svg viewBox="0 0 100 100" preserveAspectRatio="none" className="scan-boxes" aria-hidden="true">
            {boxes.map((box, at) => (
              <rect key={at} x={box.x} y={box.y} width={box.width} height={box.height} className="scan-box" vectorEffect="non-scaling-stroke" />
            ))}
          </svg>
        ) : null}
        {firstBox ? (
          <span className="scan-label" style={{ left: `${firstBox.x}%`, top: `${firstBox.y}%` }}>
            第 {source.number} 题
          </span>
        ) : null}
      </m.div>
    );

  const footer = (
    <>
      <span>原卷只读；题框在审核台里调整</span>
      {source && !variation && !removed ? (
        <Link className="linkish" to={reviewQuestionPath(source.documentId, source.questionId)}>
          在审核台打开
        </Link>
      ) : null}
    </>
  );

  return (
    <Sheet
      open={open}
      onClose={onClose}
      modal={false}
      width={560}
      minWidth={420}
      maxWidth={Math.max(420, (typeof window === "undefined" ? 1440 : window.innerWidth) - 200 - editWidth)}
      storageKey="jianti.bank.sourceW"
      offsetRight={editWidth}
      // 50：在编辑面板（51）之下、它的遮罩（49）之上。
      zIndex={50}
      ariaLabel="原卷对照"
      className="source-compare-sheet"
      header={header}
      footer={footer}
    >
      {sources.length > 1 ? (
        <div className="src-tabs" role="group" aria-label="来源">
          {sources.map((item, at) => (
            <button key={item.questionId} type="button" className="chip" aria-pressed={item.questionId === source?.questionId} onClick={() => onSourceChange(item.questionId)}>
              {at === 0 ? "主版本" : formatQuestionSource(item).title}
            </button>
          ))}
        </div>
      ) : null}
      <div className="qs-body" ref={bodyRef}>
        {content}
      </div>
    </Sheet>
  );
}
