/**
 * 上传编排的 React 壳——docs/plan/10 §2.3（文件级并发）、§2.5（SSE 接线）。
 *
 * 两层结构，刻意分开：
 *
 * - `runUploadBatch()` 是**非 React 的批处理核心**：把选中的文件交给
 *   `@jianti/domain` 的 `createDynamicConcurrencyController`，返回 `{promise, setConcurrency}`。
 *   `setConcurrency` 直接转发给 controller 实例，所以**批次进行中调它立刻生效**（会立刻重开
 *   槽位）。单测（不需要 jsdom / React）针对这一层断言并发行为。
 * - `useUploadOrchestration()` 只加 React 状态：每文件进度、结果槽、以及"最后一个排队成功的
 *   文档 id"→ `useDocumentEvents` 的 SSE 绑定。
 *
 * ## 并发只发生在文件层
 *
 * 同一文件内部严格串行（逐页渲染→上传→确认，见 `renderPdfPages`）。这里的 controller 泛化
 * 的是文件列表，不是页面。默认 2、范围 1~100（docs/rebuild/10 §1.4）。
 *
 * ## 最后一道永不-abort 的网
 *
 * `runFilePipeline` 自查永不 reject；`runUploadBatch` 仍然对每个文件再包一层 try/catch
 * （`settle()`）——因为 controller 一旦收到一次 rejection 就 `rejectPromise` 中止整批。这层网
 * 防的是"将来有人往注入的 deps 里塞了一个会 reject 的实现"，代价是一次多余的 try/catch。
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";

import {
  DEFAULT_UPLOAD_CONCURRENCY,
  createDynamicConcurrencyController,
  normalizeUploadConcurrency,
} from "@jianti/domain";
import { qk, useDocumentEvents } from "@jianti/api-client";

import { createUploadPipelineDeps } from "../lib/pipelineIo";
import {
  runFilePipeline,
  toPipelineError,
  type DocumentMetadataInput,
  type FilePipelineResult,
  type FilePipelineDeps,
  type FileProgress,
  type FileSource,
} from "../lib/runFilePipeline";

// ── 非 React 批处理核心 ───────────────────────────────────────

export interface UploadBatchOptions {
  files: readonly FileSource[];
  concurrency: number;
  /** 单文件操作——生产是 `runFilePipeline` 的偏应用。**本函数假定它不 reject**，仍会兜住。 */
  runFile: (file: FileSource, index: number) => Promise<FilePipelineResult>;
  /** 每个文件结出结果时调用（含被兜住的异常），`index` 与 `files` 对齐。 */
  onResult?: (result: FilePipelineResult, index: number) => void;
  onProgress?: (progress: FileProgress) => void;
}

export interface UploadBatch {
  /** 全部文件结出结果后 resolve（顺序与 `files` 一致）。**永不 reject**。 */
  promise: Promise<FilePipelineResult[]>;
  /** 转发给**正在跑的** controller——批次中途调也立刻生效。 */
  setConcurrency(value: unknown): void;
}

/**
 * 最后一道网：即便 `runFile` 意外 reject，也翻成一个 `failed` 标记结果，绝不把异常交给
 * controller（那会中止整批）。
 */
async function settle(
  runFile: UploadBatchOptions["runFile"],
  file: FileSource,
  index: number,
): Promise<FilePipelineResult> {
  try {
    return await runFile(file, index);
  } catch (cause) {
    return {
      status: "failed",
      fileName: file.name,
      documentId: null,
      pageCount: null,
      uploadedPages: 0,
      xobjects: { encoded: 0, degraded: 0 },
      error: toPipelineError(cause, "pipeline_rejected", `${file.name} 上传失败`),
      duplicate: null,
    };
  }
}

/**
 * 把一批文件跑完，文件级并发、可中途改并发数。非 React，可直接单测。
 */
export function runUploadBatch(options: UploadBatchOptions): UploadBatch {
  const controller = createDynamicConcurrencyController(
    [...options.files],
    options.concurrency,
    async (file, index) => {
      const result = await settle(options.runFile, file, index);
      options.onResult?.(result, index);
      return result;
    },
  );
  return {
    promise: controller.promise,
    setConcurrency: (value) => controller.setConcurrency(value),
  };
}

// ── React 壳 ────────────────────────────────────────────────

export interface UploadOrchestrationOptions {
  /**
   * 初始/权威并发数（默认 2）。**变化时会同步进本 hook**（见下方 effect）：面板显示的并发数就是
   * 下一批实际会用的并发数。findings fix round 2，finding #3——此前只有 `setConcurrency` 能改，
   * 轮询/首次 SSE 快照之前面板显示的值（如 5）与实际跑的默认值（2）可以不一致。
   */
  concurrency?: number;
  /** 教育元数据，逐文件提交给 `POST /documents`。 */
  metadata?: DocumentMetadataInput;
  /**
   * 本次上传要用的模型配置——逐文件提交给 `POST /documents/{id}/queue` 的 `profileId`。
   * 不传（或 `null`）时**省略该键**，由服务端挑默认配置（生成的 `QueueDocumentRequest.profileId`
   * 是可选字段）。传 `null` 与不传等价，不会序列化出一个 `"profileId": null`。
   */
  profileId?: string | null;
  /** 注入接缝（测试用）——逐字段盖过 `createUploadPipelineDeps` 的真实缺省。 */
  deps?: Partial<FilePipelineDeps>;
}

/** 单次 `run()` 的选项。 */
export interface UploadRunOptions {
  /**
   * 这一批带 `allowDuplicate: true` 跑（教师点了「仍然上传」/「仍然识别」，docs/rebuild/10f §2.3）：
   * 注册与入队都不再做查重拦截。缺省 `false`。
   */
  allowDuplicate?: boolean;
}

export interface UploadOrchestration {
  /** 与传给 `run()` 的文件列表**按索引对齐**；未结出结果的位置是 `null`。 */
  results: Array<FilePipelineResult | null>;
  /** 按文件名索引的最新进度——进度行直接读它。 */
  progress: Record<string, FileProgress>;
  isRunning: boolean;
  /** 最近一个排队成功的文档 id——`useDocumentEvents` 绑它（`done` 让 `qk.documents()` 失效）。 */
  activeDocumentId: string | null;
  run(files: readonly FileSource[], options?: UploadRunOptions): Promise<FilePipelineResult[]>;
  setConcurrency(value: unknown): void;
  reset(): void;
}

/**
 * 驱动一批文件上传。返回的 `setConcurrency` 会**同时**更新下一次的初始值与正在跑的 controller。
 */
export function useUploadOrchestration(
  options: UploadOrchestrationOptions = {},
): UploadOrchestration {
  const queryClient = useQueryClient();
  const [concurrency, setConcurrencyValue] = useState(() =>
    normalizeUploadConcurrency(options.concurrency ?? DEFAULT_UPLOAD_CONCURRENCY),
  );
  const [results, setResults] = useState<Array<FilePipelineResult | null>>([]);
  const [progress, setProgress] = useState<Record<string, FileProgress>>({});
  const [isRunning, setIsRunning] = useState(false);
  const [activeDocumentId, setActiveDocumentId] = useState<string | null>(null);

  const batchRef = useRef<UploadBatch | null>(null);
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // SSE 接线——T9 的 `useDocumentEvents` 的**第一个真实调用点**（docs/plan/10 §2.5）：
  // 事件名 snapshot|phase|question|job|done，`done` 由它内部失效 `qk.documents()`。
  useDocumentEvents(activeDocumentId);

  // `options.deps` 若以内联对象传入会每次渲染变引用——只用于 `run()` 时组 deps，不进依赖数组的
  // 语义判断，因此收进 ref，让 `run` 的 identity 稳定。
  const depsRef = useRef(options.deps);
  depsRef.current = options.deps;
  const metadataRef = useRef(options.metadata);
  metadataRef.current = options.metadata;
  // 选中的模型配置也走 ref：`UploadPage` 的 `useState` 一变，下一次 `run()` 就该用新值，但不该
  // 让 `run` 的 identity 随选择变化（那会重建 `startUpload`/`retry` 并打断下游 memo）。
  const profileIdRef = useRef(options.profileId);
  profileIdRef.current = options.profileId;

  const run = useCallback(
    async (
      files: readonly FileSource[],
      runOptions: UploadRunOptions = {},
    ): Promise<FilePipelineResult[]> => {
      const list = [...files];
      const deps = createUploadPipelineDeps({
        onDocumentsChanged: () => {
          void queryClient.invalidateQueries({ queryKey: qk.documents() });
        },
        ...depsRef.current,
      });

      setResults(new Array<FilePipelineResult | null>(list.length).fill(null));
      setProgress({});
      setIsRunning(true);
      setActiveDocumentId(null);

      const batch = runUploadBatch({
        files: list,
        concurrency,
        runFile: (file) =>
          runFilePipeline({
            file,
            deps,
            metadata: metadataRef.current,
            // 选中的模型配置随每一次 `run()` 读最新值——不选时留 `undefined`，入队请求省略该键。
            profileId: profileIdRef.current ?? undefined,
            allowDuplicate: runOptions.allowDuplicate ?? false,
            onProgress: (update) => {
              if (!mountedRef.current) return;
              setProgress((prev) => ({ ...prev, [update.fileName]: update }));
            },
          }),
        onResult: (result, index) => {
          if (!mountedRef.current) return;
          setResults((prev) => prev.map((slot, slotIndex) => (slotIndex === index ? result : slot)));
          if (result.status === "completed" && result.documentId) {
            setActiveDocumentId(result.documentId);
          }
        },
      });
      batchRef.current = batch;

      try {
        return await batch.promise;
      } finally {
        batchRef.current = null;
        if (mountedRef.current) setIsRunning(false);
      }
    },
    [concurrency, queryClient],
  );

  const setConcurrency = useCallback((value: unknown) => {
    setConcurrencyValue((prev) => normalizeUploadConcurrency(value, prev));
    // 转发给正在跑的 controller——批次中途改并发立刻重开槽位（docs/rebuild/10 §1.4）。
    batchRef.current?.setConcurrency(value);
  }, []);

  // 外部（面板显示的）并发值变化时同步进本 hook——否则展示的是服务端权威值、跑的却还是挂载时
  // 的默认值，直到有人显式 `setConcurrency`（findings fix round 2，finding #3）。`undefined` 表示
  // 调用方不托管这个值（沿用 hook 自己的状态），直接跳过。
  const suppliedConcurrency = options.concurrency;
  useEffect(() => {
    if (suppliedConcurrency === undefined) return;
    setConcurrency(suppliedConcurrency);
  }, [suppliedConcurrency, setConcurrency]);

  const reset = useCallback(() => {
    setResults([]);
    setProgress({});
    setActiveDocumentId(null);
  }, []);

  return useMemo(
    () => ({ results, progress, isRunning, activeDocumentId, run, setConcurrency, reset }),
    [results, progress, isRunning, activeDocumentId, run, setConcurrency, reset],
  );
}
