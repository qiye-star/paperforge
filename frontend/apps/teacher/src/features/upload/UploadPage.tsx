/**
 * 上传工作台——挂 `/`（docs/plan/10 §2.2、契约裁定 #10）。这一层只做**接线**：编排、取数、
 * SSE、路由参数都在这里组合，展示交给 `components/*`。业务逻辑早就在 T10~T12 落地
 * （`useUploadOrchestration` / `usePairDetection` / `useAnswerImportOrchestration` /
 * `runFilePipeline`），本文件不重新实现任何一条。
 *
 * ## 三个接线要点
 *
 * 1. **并发值有两个来源**：`ConcurrencyPanel` 的「应用」直接喂 `orchestration.setConcurrency`
 *    （批次中途也立刻生效），同时 `PUT /queue/concurrency` 持久化；`/queue/events` 的
 *    `snapshot` 把别的标签页的改动喂回同一个入口（docs/rebuild/10 §1.4 明确要求）。
 * 2. **队列视图合并两个来源**：当前批次（本地流水线结果/进度）与 `GET /documents`（刷新后仍在
 *    处理中的服务端文档）。本地结果按文件名累积进 `tasks` map，所以"重试单个文件"不会把同批
 *    其余行从视图里抹掉（`run()` 本身会重置 hook 的 results 数组）。
 * 3. **`?resume=:documentId`**（裁定 #10）：文档在队列里可见就高亮，否则只是正常打开拖拽区，
 *    由 checksum 去重接管重复上传——不额外报错。
 * 4. **队列暂停/继续**（docs/rebuild/10 §1.4）：`POST /queue/pause|resume` 的钩子在这里接，
 *    控件渲染在页头右侧的 `QueuePopover`（09c §6.3，与队列同屏）；`paused` 只读 `GET /queue` 的权威值。
 * 5. **导入查重**（docs/rebuild/10f §2.3）：「仍然上传 / 仍然识别」带 `allowDuplicate: true` 重跑这一个
 *    文件，并记住这个文件名——之后对它的「重试」（比如停在 `waiting_model` 配好模型后）照样带着，
 *    教师不会被同一道查重问第二次；重新「开始上传」一批时清掉。「用已有的」删掉这次上传，再站内
 *    跳到已有文档的审核页。
 *
 * ## 09c §六 的版面
 *
 * 页头（`PageHeader`「工作台」+ 待审核 / 正在识题两个计数 + 队列按钮 +「导入试卷」）→ 可折叠的导入面板
 * （`ImportPanel`：拖放区、配对、选中文件清单 | 卷面信息、模型）→ 两个列表（`QueueView`）；整页拖放（`DropOverlay`）。
 * 选文件改为**并入**选中清单（同名替换，执行口径 7），可逐个移除或清空。服务端识题中的进度只读
 * `qk.documentProgress` 缓存（不新开 SSE）。
 */
import { skipToken, useQueries } from "@tanstack/react-query";
import { LayoutDashboard, Upload } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useNavigate, useSearchParams } from "react-router";

import { normalizeUploadConcurrency, DEFAULT_UPLOAD_CONCURRENCY } from "@jianti/domain";
import { CountUp, DropOverlay, PageHeader, readPref, useEducationScope, writePref } from "@jianti/ui";
import {
  qk,
  type DocumentProgress,
  useBindUnknownAnswer,
  useDocument,
  useDocumentList,
  useModelProfiles,
  usePauseQueue,
  useQueueEvents,
  useQueueOverview,
  useResumeQueue,
  useSetQueueConcurrency,
} from "@jianti/api-client";

import { AnswerImportDialog } from "./components/AnswerImportDialog";
import { ConcurrencyPanel } from "./components/ConcurrencyPanel";
import { ImportPanel } from "./components/ImportPanel";
import { ModelSelectPanel } from "./components/ModelSelectPanel";
import { PairDetectionPrompt } from "./components/PairDetectionPrompt";
import { PickedFileList } from "./components/PickedFileList";
import { QueuePopover } from "./components/QueuePopover";
import { QueueView } from "./components/QueueView";
import { SourceMetaPanel } from "./components/SourceMetaPanel";
import { UploadDropzone } from "./components/UploadDropzone";
import type { QueueTask, ServerProgress, UseExistingTarget } from "./components/UploadTaskRow";
import { useAnswerQuestionOptions } from "./lib/answerImportQuestions";
import {
  DEFAULT_PAIR_CHOICE,
  applyPairChoice,
  resolveResumedDocumentId,
  type PairChoice,
} from "./lib/fileSelection";
import { useAnswerImportOrchestration } from "./hooks/useAnswerImportOrchestration";
import { useDiscardDuplicateUpload } from "./hooks/useDiscardDuplicateUpload";
import { usePairDetection } from "./hooks/usePairDetection";
import { usePdfPageCounts } from "./hooks/usePdfPageCounts";
import { useUploadOrchestration } from "./hooks/useUploadOrchestration";
import { IMPORT_OPEN_KEY, resolveImportOpen } from "./lib/importOpen";
import { mergeProgress, mergeResults, resetTasksForRun } from "./lib/queueTasks";
import type { DocumentMetadataInput } from "./lib/runFilePipeline";

export function UploadPage() {
  const [searchParams, setSearchParams] = useSearchParams();
  const navigate = useNavigate();
  const scope = useEducationScope();

  const [metadata, setMetadata] = useState<DocumentMetadataInput>(() => ({ subject: scope.subject }));
  const [files, setFiles] = useState<File[]>([]);
  const [filesByName, setFilesByName] = useState<Map<string, File>>(() => new Map());
  const [tasks, setTasks] = useState<Map<string, QueueTask>>(() => new Map());
  const [pairChoice, setPairChoice] = useState<PairChoice>(DEFAULT_PAIR_CHOICE);
  const [concurrencyValue, setConcurrencyValue] = useState(DEFAULT_UPLOAD_CONCURRENCY);
  const [selectedProfileId, setSelectedProfileId] = useState<string | null>(null);
  const [answerTargetId, setAnswerTargetId] = useState<string | null>(null);
  // `?answerImport=` 指向一份不在最近 100 份里的旧文档时（final-review-C I1），`useDocument` 查回来的
  // 名字存在这里——`serverDocuments`（`useDocumentList`）里找不到它，`answerTargetName` 才会落到这个值上。
  const [answerTargetNameOverride, setAnswerTargetNameOverride] = useState<string | null>(null);
  // 已经成功绑定（`POST …/bind` 返回 ok）的题号——从未匹配列表里去掉，让「未匹配 N」跟着动。
  const [boundNumbers, setBoundNumbers] = useState<string[]>([]);
  // 教师点过「仍然上传 / 仍然识别」的文件名（docs/rebuild/10f §2.3）。只在发起下一次 `run()` 时读，
  // 不参与渲染，所以用 ref。
  const allowDuplicateRef = useRef<Set<string>>(new Set());
  // 整页拖放被 accept 滤掉的数量（文案与 UploadDropzone 的拒收提示相同）。
  const [dropRejected, setDropRejected] = useState(0);
  // 导入面板开合：null = 跟默认规则走（resolveImportOpen）；手动开合同时写本机偏好，自动展开 / 收起只改这一次会话。
  const [importOverride, setImportOverride] = useState<boolean | null>(null);

  // 选中的模型配置随 `ModelSelectPanel` 走，透传给 hook（每一次 `run()` 读最新值）——不选时
  // 服务端挑默认（findings fix round 1，报告 Concern 1）。**面板会把它的默认回退上报进来**
  // （findings fix round 2，finding #2），所以这里的值始终等于面板显示的那一个。
  // 并发值由页面托管（服务端快照 / 面板「应用」都汇到这里），再透传给 hook——面板显示的就是
  // 下一批实际用的（finding #3）。
  const orchestration = useUploadOrchestration({
    metadata,
    profileId: selectedProfileId,
    concurrency: concurrencyValue,
  });
  const pairDetection = usePairDetection(files.map((file) => file.name));
  const pageCounts = usePdfPageCounts(files);
  // 按配对选择过滤后真正要上传的文件——「开始上传 N 份」与 startUpload 共用。
  const chosen = useMemo(() => applyPairChoice(files, pairDetection, pairChoice), [files, pairDetection, pairChoice]);
  const skippedNames = useMemo(() => {
    const kept = new Set(chosen);
    return new Set(files.filter((file) => !kept.has(file)).map((file) => file.name));
  }, [chosen, files]);

  const documentList = useDocumentList({ pageSize: 100 });
  const queueOverview = useQueueOverview();
  const setQueueConcurrency = useSetQueueConcurrency();
  const pauseQueue = usePauseQueue();
  const resumeQueue = useResumeQueue();
  const modelProfiles = useModelProfiles();
  const answerImport = useAnswerImportOrchestration();
  const discardDuplicate = useDiscardDuplicateUpload();
  const questionOptions = useAnswerQuestionOptions(answerTargetId);
  const bindUnknownAnswer = useBindUnknownAnswer(
    answerTargetId ?? "",
    answerImport.result?.importId ?? "",
  );

  // 累积本地结果/进度——重试单文件时不会丢掉同批其余行。
  useEffect(() => {
    setTasks((previous) => mergeResults(previous, orchestration.results));
  }, [orchestration.results]);
  useEffect(() => {
    setTasks((previous) => mergeProgress(previous, orchestration.progress));
  }, [orchestration.progress]);

  // 服务端是权威现值（可能被别的标签页改过）——展示跟随它。
  const serverConcurrency = queueOverview.data?.concurrency;
  useEffect(() => {
    if (typeof serverConcurrency === "number") {
      setConcurrencyValue(normalizeUploadConcurrency(serverConcurrency));
    }
  }, [serverConcurrency]);

  // 并发值的"当前显示值"镜像（含乐观更新）——`PUT /queue/concurrency` 失败时用它回滚，
  // 读 ref 而不是把值闭包进 `applyConcurrency`，那样回调会随每次并发变化重建。
  const concurrencyRef = useRef(concurrencyValue);
  useEffect(() => {
    concurrencyRef.current = concurrencyValue;
  }, [concurrencyValue]);

  // `/queue/events` 的 snapshot 也喂进同一个 setConcurrency 入口（docs/rebuild/10 §1.4）。
  useQueueEvents({
    onEvent: (eventName, data) => {
      if (eventName !== "snapshot") return;
      try {
        const overview = JSON.parse(data) as { concurrency?: unknown };
        if (typeof overview.concurrency === "number") {
          setConcurrencyValue(normalizeUploadConcurrency(overview.concurrency));
          orchestration.setConcurrency(overview.concurrency);
        }
      } catch {
        // 畸形快照忽略——下一次快照/轮询会覆盖。
      }
    },
  });

  /** 选文件 / 拖文件都**并入**选中清单（同名替换，执行口径 7），并展开导入面板。 */
  const mergeFiles = useCallback((incoming: File[]) => {
    setFiles((previous) => {
      const byName = new Map(previous.map((file) => [file.name, file]));
      for (const file of incoming) byName.set(file.name, file);
      return [...byName.values()];
    });
    setPairChoice(DEFAULT_PAIR_CHOICE);
    setFilesByName((previous) => {
      const next = new Map(previous);
      for (const file of incoming) next.set(file.name, file);
      return next;
    });
    setImportOverride(true);
  }, []);

  const removeFile = useCallback((name: string) => {
    setFiles((list) => list.filter((file) => file.name !== name));
  }, []);

  const clearFiles = useCallback(() => {
    setFiles([]);
    setDropRejected(0);
  }, []);

  const startUpload = useCallback(async () => {
    if (chosen.length === 0) return;
    setFilesByName((previous) => {
      const next = new Map(previous);
      for (const file of chosen) next.set(file.name, file);
      return next;
    });
    setTasks((previous) => resetTasksForRun(previous, chosen.map((file) => file.name)));
    // 新的一批是新选的文件——上一轮对同名文件的「仍然上传」不延续过来，查重照常拦。
    for (const file of chosen) allowDuplicateRef.current.delete(file.name);
    // 09c §6.4：点「开始上传」后 500ms 自动收起导入面板（自动收起不写本机偏好）。
    window.setTimeout(() => setImportOverride(false), 500);
    await orchestration.run(chosen);
  }, [chosen, orchestration]);

  const retry = useCallback(
    async (fileName: string) => {
      const file = filesByName.get(fileName);
      if (!file) return;
      setTasks((previous) => resetTasksForRun(previous, [fileName]));
      await orchestration.run([file], { allowDuplicate: allowDuplicateRef.current.has(fileName) });
    },
    [filesByName, orchestration],
  );

  /** 「仍然上传」/「仍然识别」：带 `allowDuplicate: true` 重跑这一个文件（docs/rebuild/10f §2.3）。 */
  const runAllowingDuplicate = useCallback(
    async (fileName: string) => {
      const file = filesByName.get(fileName);
      if (!file) return;
      allowDuplicateRef.current.add(fileName);
      // 这一行上次「用已有的」留下的错误作废（行马上要显示新一轮的进度）。
      if (discardDuplicate.variables?.fileName === fileName) discardDuplicate.reset();
      setTasks((previous) => resetTasksForRun(previous, [fileName]));
      await orchestration.run([file], { allowDuplicate: true });
    },
    [discardDuplicate, filesByName, orchestration],
  );

  /** 「用已有的」：删掉这次上传（还没有题），成功后站内跳到已有文档的审核页。 */
  const adoptExisting = useCallback(
    (target: UseExistingTarget) => {
      discardDuplicate.mutate(target, {
        onSuccess: () => navigate(`/documents/${target.existingDocumentId}/review`),
      });
    },
    [discardDuplicate, navigate],
  );

  const applyConcurrency = useCallback(
    (value: number) => {
      const previous = concurrencyRef.current;
      setConcurrencyValue(value);
      orchestration.setConcurrency(value);
      setQueueConcurrency.mutate(
        { concurrency: value },
        {
          // `PUT /queue/concurrency` 失败：**整体回滚**到上一个已生效的值——正在跑的批次与面板
          // 都不假装新值生效，同时让面板把错误显示出来（findings fix round 1，报告 Concern 4）。
          onError: () => {
            setConcurrencyValue(previous);
            orchestration.setConcurrency(previous);
          },
        },
      );
    },
    [orchestration, setQueueConcurrency],
  );

  /**
   * 暂停 / 继续队列。
   *
   * `paused` 的权威值来自 `GET /queue`（`queueOverview.data.paused`，`/queue/events` 的
   * `snapshot` 会持续刷新它）——这里**不另存一份开关状态**：点了按钮就发请求，服务端回执里的
   * `overview` 由两个 mutation 的 `onSuccess` 写回同一份缓存（见 `queries/queue.ts`），界面跟着
   * 权威值走。两个动作互斥，发新的之前先把另一个的错误清掉，免得旧错误一直挂在那里。
   */
  const handlePauseQueue = useCallback(() => {
    resumeQueue.reset();
    pauseQueue.mutate({});
  }, [pauseQueue, resumeQueue]);

  const handleResumeQueue = useCallback(() => {
    pauseQueue.reset();
    resumeQueue.mutate();
  }, [pauseQueue, resumeQueue]);

  const submitAnswerImport = useCallback(
    (file: File, overwrite: boolean, options: { allowDuplicate?: boolean } = {}) => {
      if (!answerTargetId) return;
      // 新一轮导入会给出全新的未匹配集合——上一轮的绑定记录与绑定错误整体作废。
      setBoundNumbers([]);
      bindUnknownAnswer.reset();
      void answerImport.run(file, answerTargetId, {
        overwrite,
        allowDuplicate: options.allowDuplicate ?? false,
      });
    },
    [answerImport, answerTargetId, bindUnknownAnswer],
  );

  const bindUnknown = useCallback(
    (number: string, questionId: string) => {
      if (!answerTargetId || !answerImport.result?.importId) return;
      bindUnknownAnswer.mutate(
        { number, questionId, overwrite: false },
        {
          // 绑定成功才把题号从未匹配列表里摘掉（失败时列表与错误提示都留着，见下）。
          onSuccess: () =>
            setBoundNumbers((previous) =>
              previous.includes(number) ? previous : [...previous, number],
            ),
        },
      );
    },
    [answerImport.result?.importId, answerTargetId, bindUnknownAnswer],
  );

  /** 关闭弹窗即把这一轮导入的整套状态清掉——重开（可能是另一份文档）从空开始。 */
  const closeAnswerImport = useCallback(() => {
    setAnswerTargetId(null);
    setAnswerTargetNameOverride(null);
    setBoundNumbers([]);
    bindUnknownAnswer.reset();
    answerImport.reset();
  }, [answerImport, bindUnknownAnswer]);

  const queueTasks = useMemo(() => [...tasks.values()], [tasks]);
  // 提成 useMemo：`documentList.data?.items ?? []` 每次渲染都是一个新数组字面量，
  // 直接喂下面的 `visibleDocumentIds` 会让那个 useMemo 每帧重算（`react-hooks/exhaustive-deps`）。
  const serverDocuments = useMemo(() => documentList.data?.items ?? [], [documentList.data]);
  const resumeId = searchParams.get("resume");
  const visibleDocumentIds = useMemo(() => {
    const ids = new Set<string>();
    for (const task of tasks.values()) if (task.documentId) ids.add(task.documentId);
    for (const document of serverDocuments) ids.add(document.id);
    return ids;
  }, [serverDocuments, tasks]);
  const resumedDocumentId = resolveResumedDocumentId(resumeId, visibleDocumentIds);

  // `?answerImport=:documentId`（Task F0 / docs/plan/16 §2.6，答案补录深链入口；final-review-C I1
  // 之后不再局限于「最近 100 份」）：id 出现在可见文档里就直接打开——服务端列表是异步到达的，
  // `visibleDocumentIds` 还没包含它时这个 effect 会在下一次它变化时再试一次。等 `useDocumentList`
  // 首次加载完、确认这个 id 真的不在这一页最近 100 份里时，退回 `useDocument(id)` 按 id 直查一次
  // （题库/审核台的深链可以指向任意年龄的文档，不受这个列表分页上限约束）：200 就用它的 `name` 打开
  // 弹窗，404（或不属于这个租户）静默忽略。两条路径最终都会把参数从 URL 里摘掉（`replace`，保留
  // `resume` 等其他参数），避免刷新/前进后退时反复重开同一个弹窗。
  const answerImportParam = searchParams.get("answerImport");
  const answerImportVisible = answerImportParam ? visibleDocumentIds.has(answerImportParam) : false;
  const needsAnswerImportLookup = Boolean(answerImportParam) && !documentList.isLoading && !answerImportVisible;
  const answerImportLookup = useDocument(needsAnswerImportLookup ? answerImportParam : null);

  const clearAnswerImportParam = useCallback(() => {
    setSearchParams(
      (previous) => {
        const next = new URLSearchParams(previous);
        next.delete("answerImport");
        return next;
      },
      { replace: true },
    );
  }, [setSearchParams]);

  useEffect(() => {
    if (!answerImportParam) return;
    if (answerImportVisible) {
      setAnswerTargetId(answerImportParam);
      clearAnswerImportParam();
      return;
    }
    if (!needsAnswerImportLookup) return; // `useDocumentList` 还没加载完，等它落定后再判断一次。
    if (answerImportLookup.data) {
      setAnswerTargetId(answerImportParam);
      setAnswerTargetNameOverride(answerImportLookup.data.name);
      clearAnswerImportParam();
      return;
    }
    if (answerImportLookup.isError) {
      // 404，或这份文档不属于当前租户：按裁定静默忽略，只摘掉参数、不报错。
      clearAnswerImportParam();
    }
  }, [
    answerImportParam,
    answerImportVisible,
    needsAnswerImportLookup,
    answerImportLookup.data,
    answerImportLookup.isError,
    clearAnswerImportParam,
  ]);

  const answerTargetName = answerTargetId
    ? (serverDocuments.find((document) => document.id === answerTargetId)?.name ?? answerTargetNameOverride)
    : null;
  const enabledProfileCount = (modelProfiles.data?.items ?? []).filter((p) => p.enabled).length;

  // 页头摘要（09c §6.2）：服务端 reviewing 数；uploading + extracting 数。
  const reviewingCount = serverDocuments.filter((doc) => doc.status === "reviewing").length;
  const workingCount = serverDocuments.filter((doc) => doc.status === "uploading" || doc.status === "extracting").length;

  // 导入面板开合（09c §6.4）：没有任何文档也没有本机任务时默认展开；否则按本机记忆。
  const hasAnything = serverDocuments.length > 0 || tasks.size > 0;
  const importOpen =
    importOverride ?? resolveImportOpen({ stored: readPref(IMPORT_OPEN_KEY), hasAnything, loading: documentList.isLoading });
  function setImportOpenPersisted(open: boolean): void {
    setImportOverride(open);
    writePref(IMPORT_OPEN_KEY, open ? "open" : "closed");
  }

  // 服务端识题中的进度（09c §6.6）：只读 qk.documentProgress 的缓存（当前批次的 SSE 已经在写它）；
  // enabled:false + skipToken 保证不发请求、不新开连接。
  const extractingIds = useMemo(
    () => serverDocuments.filter((doc) => doc.status === "extracting").map((doc) => doc.id),
    [serverDocuments],
  );
  const progressQueries = useQueries({
    queries: extractingIds.map((id) => ({ queryKey: qk.documentProgress(id), enabled: false as const, queryFn: skipToken })),
  });
  const serverProgress = useMemo(() => {
    const map = new Map<string, ServerProgress>();
    progressQueries.forEach((query, index) => {
      const data = query.data as DocumentProgress | undefined;
      const id = extractingIds[index];
      if (id && data && data.questionTotal && data.questionTotal > 0) {
        map.set(id, { done: data.completedCount ?? 0, total: data.questionTotal });
      }
    });
    return map;
  }, [progressQueries, extractingIds]);

  return (
    <div className="page-shell upload-workbench">
      <PageHeader
        title="工作台"
        icon={<LayoutDashboard size={20} strokeWidth={1.75} />}
        summary={
          <>
            <span className="pip attention">
              <b>
                <CountUp value={reviewingCount} />
              </b>{" "}
              份待审核
            </span>
            <span className="pip run">
              <b>
                <CountUp value={workingCount} />
              </b>{" "}
              份正在识题
            </span>
          </>
        }
        actions={
          <>
            <QueuePopover
              paused={queueOverview.data?.paused ?? false}
              pauseReason={queueOverview.data?.pauseReason ?? null}
              concurrency={concurrencyValue}
              onPause={handlePauseQueue}
              onResume={handleResumeQueue}
              pausePending={pauseQueue.isPending}
              resumePending={resumeQueue.isPending}
              error={pauseQueue.error?.message ?? resumeQueue.error?.message ?? null}
              controlsDisabled={queueOverview.isLoading}
              concurrencyPanel={
                <ConcurrencyPanel
                  value={concurrencyValue}
                  isRunning={orchestration.isRunning}
                  saving={setQueueConcurrency.isPending}
                  error={setQueueConcurrency.error?.message ?? null}
                  onApply={applyConcurrency}
                />
              }
            />
            <button
              type="button"
              className="btn btn-primary"
              aria-expanded={importOpen}
              aria-controls="import-panel"
              onClick={() => setImportOpenPersisted(!importOpen)}
            >
              <Upload size={16} aria-hidden="true" /> 导入试卷
            </button>
          </>
        }
      />

      {resumeId ? (
        <p className={resumedDocumentId ? "upload-resume-note found" : "upload-resume-note"}>
          {resumedDocumentId
            ? "已定位到要恢复的文档，下方队列中已高亮。"
            : "队列里暂时看不到该文档。请重新拖入修正后的 PDF——内容寻址去重会识别出它是同一份，不会重复导入。"}
        </p>
      ) : null}

      <ImportPanel
        id="import-panel"
        open={importOpen}
        fileCount={chosen.length}
        running={orchestration.isRunning}
        onCollapse={() => setImportOpenPersisted(false)}
        onStart={() => void startUpload()}
        left={
          <>
            <UploadDropzone onFiles={mergeFiles} disabled={orchestration.isRunning} />
            {pairDetection.hasPairs && files.length > 0 ? (
              <PairDetectionPrompt
                groups={pairDetection.groups}
                choice={pairChoice}
                onChoiceChange={setPairChoice}
              />
            ) : null}
            {dropRejected > 0 ? (
              <p className="upload-dropzone-rejected">已忽略 {dropRejected} 个非 PDF 文件。</p>
            ) : null}
            <PickedFileList
              files={files}
              skippedNames={skippedNames}
              filteredByPair={pairDetection.hasPairs}
              pageCounts={pageCounts}
              onRemove={removeFile}
              onClear={clearFiles}
            />
          </>
        }
        right={
          <>
            <SourceMetaPanel
              metadata={metadata}
              disabled={orchestration.isRunning}
              onChange={(patch) => setMetadata((previous) => ({ ...previous, ...patch }))}
            />
            <ModelSelectPanel
              profiles={modelProfiles.data?.items ?? []}
              isLoading={modelProfiles.isLoading}
              hasError={modelProfiles.isError}
              selectedProfileId={selectedProfileId}
              defaultProfileId={modelProfiles.data?.defaultProfileId ?? null}
              onSelect={setSelectedProfileId}
            />
            {enabledProfileCount === 0 && !modelProfiles.isLoading ? (
              <p className="upload-model-fallback">未启用模型时任务会停在「等待模型配置」，重试不重传。</p>
            ) : null}
          </>
        }
      />

      <QueueView
        tasks={queueTasks}
        serverDocuments={serverDocuments}
        serverLoading={documentList.isLoading}
        highlightDocumentId={resumedDocumentId}
        onRetry={(fileName) => void retry(fileName)}
        retryDisabled={orchestration.isRunning}
        onImportAnswers={setAnswerTargetId}
        onAllowDuplicate={(fileName) => void runAllowingDuplicate(fileName)}
        onUseExisting={adoptExisting}
        useExistingPendingFileName={
          discardDuplicate.isPending ? (discardDuplicate.variables?.fileName ?? null) : null
        }
        useExistingError={
          discardDuplicate.error && discardDuplicate.variables
            ? {
                fileName: discardDuplicate.variables.fileName,
                message: discardDuplicate.error.message,
              }
            : null
        }
        serverProgress={serverProgress}
      />

      <AnswerImportDialog
        open={answerTargetId !== null}
        targetDocumentId={answerTargetId}
        targetDocumentName={answerTargetName}
        questionOptions={questionOptions.data ?? []}
        optionsLoading={questionOptions.isLoading}
        optionsError={questionOptions.isError}
        isRunning={answerImport.isRunning}
        progress={answerImport.progress}
        result={answerImport.result}
        boundNumbers={boundNumbers}
        bindError={bindUnknownAnswer.error?.message ?? null}
        onClose={closeAnswerImport}
        onSubmit={submitAnswerImport}
        onBind={bindUnknown}
        bindPending={bindUnknownAnswer.isPending}
      />

      <DropOverlay
        disabled={orchestration.isRunning}
        accept="application/pdf,.pdf"
        title={(count) => `松手即可导入 ${count} 份 PDF`}
        hint="支持批量选择，最多 100 份；同一份文件重复上传会被自动去重。"
        onFiles={(pdfs, rejected) => {
          if (pdfs.length > 0) mergeFiles(pdfs);
          setDropRejected(rejected);
        }}
      />
    </div>
  );
}
