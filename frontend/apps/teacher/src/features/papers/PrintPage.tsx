/**
 * 打印页（docs/rebuild/12 Task 13）——学生卷 / 解析卷，壳外裸路由：`/papers/:paperId/print`、
 * `/papers/:paperId/print/answers`（各自包一层 `<RequireAuth>`，见 `App.tsx`；这里只管页面本身）。
 *
 * 数据来自 `usePaperPrintData(paperId, variant)`（每次挂载都重新签名题图 URL，`staleTime`/`gcTime`
 * 为 0，见 `@jianti/api-client`）。取到数据后经 `fromPrintData` + `settingsFromIO` 转成
 * `buildPaperSheetModel` 的输入，画成 `<PaperSheet>`；页面本身只加一层裸壳
 * `<main className="paper-print-root">` 与一条 `.no-print` 工具条。
 *
 * ## 自动打印
 *
 * 数据一到（且地址栏没有 `?autoprint=0`）就用 `waitForPrintAssets` 等题图与字体加载完，
 * **全部成功才 `window.print()`**——宁可不打，不印空白：只要有一张题图加载失败就只在工具条给出
 * 提示，教师看清楚提示后自己决定要不要点「重新打印」。
 *
 * 这套自动流程靠 `wantPrintRef` + `[data]` 依赖的 effect 保证只在 `data`（题图签名）真的换了
 * 新引用时才跑：`handleReprint` 点击时**同步**把 `wantPrintRef.current` 置 true 再发 `refetch()`——
 * 如果这次点击之间组件因为别的原因重渲染，`data` 引用没变，effect 根本不会被 React 重新调用
 * （依赖没变），所以不会读到「重新打印」请求之前那份仍完好、但即将被替换的旧题图。只有
 * `refetch()` 真正落地、`data` 换了新对象、DOM 也已经带上新 `src` 提交完，effect 才会用**这一次**
 * 提交后的 DOM 去看图片有没有加载完——不会有「旧图片还没换句柄就被判定为已完成」的竞态。
 */
import { useEffect, useMemo, useRef, useState } from "react";
import { Link, useParams, useSearchParams } from "react-router";
import { usePaperPrintData } from "@jianti/api-client";
import { buildPaperSheetModel, type SheetVariant } from "@jianti/domain";

import { describePaperError } from "./paperErrors";
import { PaperSheet } from "./PaperSheet";
import { settingsFromIO } from "./settingsIO";
import { fromPrintData } from "./sheetInputs";
import { waitForPrintAssets } from "./waitForPrintAssets";
import "./print.css";

export type PrintPageProps = { variant: SheetVariant };

const LIBRARY_PATH = "/papers";

function printPath(paperId: string, variant: SheetVariant): string {
  const base = `/papers/${encodeURIComponent(paperId)}/print`;
  return variant === "answers" ? `${base}/answers` : base;
}

export function PrintPage({ variant }: PrintPageProps) {
  const params = useParams<{ paperId: string }>();
  const paperId = params.paperId ?? "";
  const [searchParams] = useSearchParams();
  const query = usePaperPrintData(paperId, variant);
  const data = query.data;

  const rootRef = useRef<HTMLElement | null>(null);
  /** 「这次 `data` 更新之后要不要试着打印」——初次数据到达（除非 `?autoprint=0`）与每次「重新打印」都置 true。 */
  const wantPrintRef = useRef(false);
  const autoTriedRef = useRef(false);
  const printingRef = useRef(false);
  /** 组件是否还挂载着——`waitForPrintAssets` 的等待横跨好几个事件循环，教师完全可能在等待期间就点了
   * 「返回卷库」离开。`.then` continuation 落地前必须先查这个标志，否则会在别的页面上突然弹出打印对话框
   * （`window.print()` 对当前最上层文档生效，不是对已经卸载的 `PrintPage` 生效）。 */
  const mountedRef = useRef(true);
  const [progress, setProgress] = useState<{ loaded: number; total: number } | null>(null);
  const [failedCount, setFailedCount] = useState<number | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const model = useMemo(() => {
    if (!data) return null;
    return buildPaperSheetModel({
      title: data.title,
      subtitle: data.subtitle,
      settings: settingsFromIO(data.settings),
      ...fromPrintData(data),
      variant,
    });
  }, [data, variant]);

  useEffect(() => {
    if (!data) return;
    const previousTitle = document.title;
    document.title = variant === "answers" ? `${data.title}（解析卷）` : data.title;
    return () => {
      document.title = previousTitle;
    };
  }, [data, variant]);

  useEffect(() => {
    if (!data) return;
    if (!autoTriedRef.current) {
      autoTriedRef.current = true;
      if (searchParams.get("autoprint") !== "0") wantPrintRef.current = true;
    }
    if (!wantPrintRef.current || printingRef.current) return;
    wantPrintRef.current = false;

    const rootEl = rootRef.current;
    if (!rootEl) return;

    printingRef.current = true;
    setFailedCount(null);
    setProgress({ loaded: 0, total: 0 });
    void waitForPrintAssets(rootEl, {
      onProgress: (loaded, total) => {
        if (mountedRef.current) setProgress({ loaded, total });
      },
    }).then((result) => {
      printingRef.current = false;
      if (!mountedRef.current) return; // 等待期间教师已经离开这页——不弹打印对话框、不碰已经卸载的状态。
      setProgress(null);
      setFailedCount(result.failed);
      if (result.failed === 0) window.print();
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `searchParams`/`variant` 只在 autoTriedRef 首次读取，不参与重触发
  }, [data]);

  function handleReprint(): void {
    setFailedCount(null);
    wantPrintRef.current = true;
    void query.refetch();
  }

  if (query.isError) {
    return (
      <main className="paper-print-root">
        <div className="paper-print-toolbar no-print">
          <Link to={LIBRARY_PATH}>返回卷库</Link>
          <p className="paper-print-status paper-print-status-error">{describePaperError(query.error)}</p>
        </div>
      </main>
    );
  }

  if (!data || !model) {
    return (
      <main className="paper-print-root">
        <div className="paper-print-toolbar no-print">
          <Link to={LIBRARY_PATH}>返回卷库</Link>
          <p className="paper-print-status">正在加载打印数据…</p>
        </div>
      </main>
    );
  }

  return (
    <main className="paper-print-root" ref={rootRef}>
      <div className="paper-print-toolbar no-print">
        <Link to={LIBRARY_PATH}>返回卷库</Link>
        <Link to={printPath(paperId, variant === "answers" ? "student" : "answers")}>
          {variant === "answers" ? "切到学生卷" : "切到解析卷"}
        </Link>
        <button type="button" onClick={handleReprint} disabled={progress !== null}>
          重新打印
        </button>
        {progress ? (
          <p className="paper-print-status">
            正在加载题图 {progress.loaded} / {progress.total}
          </p>
        ) : null}
        {failedCount !== null && failedCount > 0 ? (
          <p className="paper-print-status paper-print-status-error">{failedCount} 张题图加载失败，请点重新打印</p>
        ) : null}
      </div>
      <PaperSheet model={model} />
    </main>
  );
}
