/**
 * 09c §6.4：选中文件清单里的页数。上传前只开卷读 numPages（不渲染页面），一次一份、按 File 身份缓存；
 * 读不了的显示「页数未知」，不拦上传（真正的校验仍在流水线的 opening 阶段）。
 */
import { useEffect, useRef, useState } from "react";

import { openPdfDocument } from "../lib/pipelineIo";

type Opener = (bytes: ArrayBuffer) => Promise<{ numPages: number; destroy?: () => unknown }>;

// pdf.js 的 PDFDocumentProxy 有 destroy()；`PipelinePdfDocument` 这个最小形状没声明它，这里按可选读。
const defaultOpen: Opener = async (bytes) => (await openPdfDocument(bytes)) as { numPages: number; destroy?: () => unknown };

export function usePdfPageCounts(files: readonly File[], open: Opener = defaultOpen): Map<File, number | "error"> {
  const cache = useRef(new Map<File, number | "error">());
  const [, setVersion] = useState(0);

  useEffect(() => {
    let cancelled = false;
    const pending = files.filter((file) => !cache.current.has(file));
    void (async () => {
      for (const file of pending) {
        if (cancelled) return;
        try {
          const doc = await open(await file.arrayBuffer());
          cache.current.set(file, doc.numPages);
          void doc.destroy?.();
        } catch {
          cache.current.set(file, "error");
        }
        if (!cancelled) setVersion((value) => value + 1);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [files, open]);

  return new Map(files.flatMap((file) => (cache.current.has(file) ? [[file, cache.current.get(file)!] as const] : [])));
}
