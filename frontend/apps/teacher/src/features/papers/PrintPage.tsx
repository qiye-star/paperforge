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
 * 这套自动流程靠 `wantPrintRef` + `[data, printRequest]` 依赖的 effect：
 *
 * - 首次数据到达：`autoTriedRef` 把「要不要自动打印」只读一次（`?autoprint=0` 就不打）。
 * - 「重新打印」：`handleReprint` **等 `refetch()` 落地之后**才把 `wantPrintRef.current` 置 true 并把
 *   `printRequest` 计数加一（终审 I-1）。不能靠 `data` 换引用来触发——TanStack Query v5 的结构共享在
 *   重取结果与旧数据深相等时（没有题图的卷永远如此；签名没变的题图也是）保留**同一个** `data` 引用，
 *   `[data]` 的 effect 根本不会再跑。计数的这次渲染里 `query.data` 已经是重取后的那份（`refetch()`
 *   resolve 时查询状态已更新，渲染读的就是它），所以 effect 看的是**这一次**提交后带新 `src` 的 DOM，
 *   不会把即将被替换的旧题图误判为已加载完。重取期间因为别的原因重渲染 / 后台重取换了 `data`
 *   都不会触发打印（`wantPrintRef` 还是 false）。
 *
 * ## 学生卷 / 解析卷互切
 *
 * 两条打印路由在路由树里是同一位置的同一种组件，React Router 不加 key——互切时实例会被复用：
 * `autoTriedRef` 还是 true（切过去不自动打印），上一个变体挂着的等待还能在这边 `window.print()`
 * （终审 I-2）。所以导出的 `PrintPage` 只是一层外壳，按 `变体:paperId` 给真正的页面加 key，
 * 换变体 / 换卷就是卸载旧实例（`mountedRef` 置 false，挂着的等待不再打印）+ 挂一个新的。
 */
import { useEffect, useMemo, useRef, useState } from "react";
import { Link, useParams, useSearchParams } from "react-router";
import { usePaperPresets, usePaperPrintData } from "@jianti/api-client";
import { buildPaperSheetModel, resolvePreset, type SheetVariant } from "@jianti/domain";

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
  return <PrintPageView key={`${variant}:${paperId}`} paperId={paperId} variant={variant} />;
}

function PrintPageView({ paperId, variant }: { paperId: string; variant: SheetVariant }) {
  const [searchParams] = useSearchParams();
  const query = usePaperPrintData(paperId, variant);
  const presetsQuery = usePaperPresets();
  const presetVersions = presetsQuery.data?.presets;
  const fetched = query.data;
  // 阶段 14 D3：按试卷记录的预设版本排版。非 v1 的卷要等预设拉回来（或拉取失败回落 v1）再出页面、再自动打印，
  // 免得先按 v1 排版就弹打印对话框；v1 卷（含旧卷）不用等。
  const needsPresets = (fetched?.settings.presetVersion ?? 1) > 1;
  const data = fetched && (!needsPresets || !presetsQuery.isPending) ? fetched : undefined;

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
  /** 每次「重新打印」的重取落地后加一，触发打印 effect（不依赖 `data` 换引用，见文件头 I-1）。 */
  const [printRequest, setPrintRequest] = useState(0);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const model = useMemo(() => {
    if (!data) return null;
    const settings = settingsFromIO(data.settings);
    return buildPaperSheetModel({
      title: data.title,
      subtitle: data.subtitle,
      settings,
      ...fromPrintData(data),
      variant,
      preset: resolvePreset(settings.presetKey, settings.presetVersion, presetVersions),
    });
  }, [data, variant, presetVersions]);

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
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `searchParams` 只在 autoTriedRef 首次读取，不参与重触发
  }, [data, printRequest]);

  async function handleReprint(): Promise<void> {
    setFailedCount(null);
    const result = await query.refetch();
    if (!mountedRef.current || result.isError) return; // 失败时整页换成错误态，不打印
    wantPrintRef.current = true;
    setPrintRequest((count) => count + 1);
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
        <button type="button" onClick={() => void handleReprint()} disabled={progress !== null || query.isFetching}>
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
