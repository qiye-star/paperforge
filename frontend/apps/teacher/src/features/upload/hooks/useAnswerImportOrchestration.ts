/**
 * 答案卷补充导入的 React 壳——docs/plan/10 §2.6。
 *
 * 编排逻辑全在 `runAnswerImportPipeline.ts`（非 React、永不 reject）：上传答案卷自成文档、
 * 每 4 页一批提交匹配、最后一批 `final: true`。这里只加 `isRunning` / `result` / `progress`
 * 三个 UI 状态，以及一个 `run(file, targetDocumentId, {overwrite})` 入口。
 *
 * 与 `useUploadOrchestration` 的区别：答案卷**没有文件级并发**（一次一份答案卷，服务端还会
 * 按批调模型），也没有 SSE 绑定——它不产生 `document_jobs`，"进度"就是批次数。
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";

import { qk } from "@jianti/api-client";

import {
  createAnswerImportPipelineDeps,
  runAnswerImportPipeline,
  type AnswerImportPipelineDeps,
  type AnswerImportPipelineResult,
} from "../lib/runAnswerImportPipeline";
import type { FileProgress, FileSource } from "../lib/runFilePipeline";

export interface AnswerImportOrchestrationOptions {
  /** 注入接缝（测试用）——逐字段盖过 `createAnswerImportPipelineDeps` 的真实缺省。 */
  deps?: Partial<AnswerImportPipelineDeps>;
}

export interface AnswerImportRunOptions {
  /** 显式覆盖已有答案（默认只填空，docs/rebuild/10 §2.6 硬伤 #3）。 */
  overwrite?: boolean;
  /** 教师在同名提示上点了「仍然上传」（docs/rebuild/10f §2.3）。缺省 `false`。 */
  allowDuplicate?: boolean;
}

export interface AnswerImportOrchestration {
  isRunning: boolean;
  /** 最近一次运行的结果（成功或失败），未跑过为 `null`。 */
  result: AnswerImportPipelineResult | null;
  /** 最近一次进度回调（批次进度是 `stage: "importing_answers"`）。 */
  progress: FileProgress | null;
  run(
    file: FileSource,
    targetDocumentId: string,
    options?: AnswerImportRunOptions,
  ): Promise<AnswerImportPipelineResult>;
  reset(): void;
}

export function useAnswerImportOrchestration(
  options: AnswerImportOrchestrationOptions = {},
): AnswerImportOrchestration {
  const queryClient = useQueryClient();
  const [isRunning, setIsRunning] = useState(false);
  const [result, setResult] = useState<AnswerImportPipelineResult | null>(null);
  const [progress, setProgress] = useState<FileProgress | null>(null);

  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // 与 hook 的依赖数组解耦：调用方传内联对象时不会让 `run` 的 identity 每帧变。
  const depsRef = useRef(options.deps);
  depsRef.current = options.deps;

  const run = useCallback(
    async (
      file: FileSource,
      targetDocumentId: string,
      runOptions: AnswerImportRunOptions = {},
    ): Promise<AnswerImportPipelineResult> => {
      const deps = createAnswerImportPipelineDeps({
        // 新文档 + 答案写入都会改变列表/目标卷，两个 key 都失效（答案文本落在题目行上）。
        onDocumentsChanged: () => {
          void queryClient.invalidateQueries({ queryKey: qk.documents() });
          void queryClient.invalidateQueries({ queryKey: qk.document(targetDocumentId) });
        },
        ...depsRef.current,
      });

      setIsRunning(true);
      setProgress(null);
      try {
        const outcome = await runAnswerImportPipeline({
          file,
          targetDocumentId,
          deps,
          overwrite: runOptions.overwrite,
          allowDuplicate: runOptions.allowDuplicate,
          onProgress: (update) => {
            if (mountedRef.current) setProgress(update);
          },
        });
        if (mountedRef.current) setResult(outcome);
        return outcome;
      } finally {
        if (mountedRef.current) setIsRunning(false);
      }
    },
    [queryClient],
  );

  const reset = useCallback(() => {
    setResult(null);
    setProgress(null);
  }, []);

  return useMemo(
    () => ({ isRunning, result, progress, run, reset }),
    [isRunning, result, progress, run, reset],
  );
}
