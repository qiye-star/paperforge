/**
 * 卷库右栏（画板 J-Papers）：缩略图 + 元信息 + 「继续编辑 / 复制一份 / 打印学生卷 / 打印答案卷」+ 「移动到… / 重命名 / 删除」。
 *
 * - 缩略图：`usePaper(id)` → `fromDraft` → `buildPaperSheetModel(student)` → `PaperSheet`，`scale(0.22)` 放进 170×240
 *   的裁切框（首屏即可）。只在选中时请求，不预取。
 * - 元信息与列表同源（`PaperSummaryOut`），写操作后跟着 `/paper-library` 的重新请求一起更新。
 * - 已布置为作业（`assignmentCount > 0`）不能删除；并发下服务端 409 `paper_assigned` 照样显示在确认框里。
 * - 「布置为作业」（docs/plan/13 Task 14）：打开 `features/assignments/AssignDialog`；空卷不能布置（服务端 422），按钮置灰；
 *   只在学校模式显示（与导航里作业 / 班级的 `schoolOnly` 同一口径，teacherMode 取 `useTeacherMode`，加载中按个人模式处理）。
 */
import { useMemo, useState } from "react";
import { Link } from "react-router";
import { ConfirmDialog } from "@jianti/ui";
import {
  useCopyPaper,
  useTeacherMode,
  useDeletePaper,
  usePaper,
  usePaperPresets,
  useUpdatePaperMeta,
  type components,
} from "@jianti/api-client";
import { buildPaperSheetModel, formatScore, presetByKey, resolvePreset, stageLabel, type DraftItem, type FetchedPreset } from "@jianti/domain";

import { AssignDialog } from "../assignments/AssignDialog";
import { MoveDialog, type MoveTarget } from "./MoveDialog";
import { NameDialog } from "./NameDialog";
import { PaperSheet } from "./PaperSheet";
import { describePaperError } from "./paperErrors";
import { folderPath, formatUpdatedAt } from "./paperLibraryModel";
import { settingsFromIO } from "./settingsIO";
import { fromDraft } from "./sheetInputs";

type Schemas = components["schemas"];
type PaperFolder = Schemas["PaperFolderOut"];
type PaperSummary = Schemas["PaperSummaryOut"];
type Paper = Schemas["PaperOut"];
type BankQuestion = Schemas["BankQuestionOut"];

/** 与后端 `PaperWriteIn.title` 一致：1~120 字。 */
const PAPER_TITLE_MAX = 120;

export type PaperDetailsPanelProps = {
  summary: PaperSummary | null;
  folders: readonly PaperFolder[];
  onSelect(paperId: string): void;
  onDeleted(paperId: string): void;
};

type DialogKind = "rename" | "move" | "delete" | "assign" | null;

function useThumbnailModel(paper: Paper | undefined, presets: readonly FetchedPreset[] | undefined) {
  return useMemo(() => {
    if (!paper) return null;
    const questions: Record<string, BankQuestion> = {};
    const items: DraftItem[] = [];
    for (const item of paper.items) {
      questions[item.questionId] = item.question;
      items.push({ questionId: item.questionId, sectionId: item.sectionId, score: item.score });
    }
    const inputs = fromDraft(items, questions);
    const settings = settingsFromIO(paper.settings);
    return buildPaperSheetModel({
      title: paper.title,
      subtitle: paper.subtitle,
      settings,
      items: inputs.items,
      materials: inputs.materials,
      variant: "student",
      // 缩略图也按这份卷记录的预设版本渲染（阶段 14 D3）。
      preset: resolvePreset(settings.presetKey, settings.presetVersion, presets),
    });
  }, [paper, presets]);
}

function Details({ summary, folders, onSelect, onDeleted }: PaperDetailsPanelProps & { summary: PaperSummary }) {
  const [dialog, setDialog] = useState<DialogKind>(null);
  const paperQuery = usePaper(summary.id);
  const paper = paperQuery.data?.id === summary.id ? paperQuery.data : undefined;
  const presetVersions = usePaperPresets().data?.presets;
  const model = useThumbnailModel(paper, presetVersions);
  const updateMeta = useUpdatePaperMeta();
  const deletePaper = useDeletePaper();
  const copyPaper = useCopyPaper();
  const { teacherMode } = useTeacherMode();

  const preset = presetByKey(summary.presetKey);
  const sectionCount = paper ? new Set(paper.items.map((item) => item.sectionId)).size : null;
  const assigned = summary.assignmentCount > 0;
  const paperPath = `/papers/${encodeURIComponent(summary.id)}`;

  function open(kind: NonNullable<DialogKind>) {
    updateMeta.reset();
    deletePaper.reset();
    setDialog(kind);
  }
  const close = () => setDialog(null);

  const moveTargets: MoveTarget[] = [
    { id: null, label: "未归档" },
    ...folders
      .map((folder) => ({ id: folder.id, label: folderPath(folder.id, folders) }))
      .sort((left, right) => left.label.localeCompare(right.label, "zh-CN")),
  ];

  return (
    <>
      <div className="paper-thumb-stage">
        <div className="paper-thumb" aria-hidden="true">
          {model ? (
            <div className="paper-thumb-scale">
              <PaperSheet model={model} />
            </div>
          ) : (
            <span className="paper-thumb-placeholder">{paperQuery.isError ? "预览加载失败" : "正在生成预览…"}</span>
          )}
        </div>
      </div>
      <div className="paper-details-body">
        <h2 className="paper-details-title">{summary.title}</h2>
        <dl className="paper-details-kv">
          <dt>学科</dt>
          <dd>
            {stageLabel(summary.stage)} · {summary.subject}
          </dd>
          <dt>题目</dt>
          <dd>{sectionCount === null ? `${summary.questionCount} 题` : `${summary.questionCount} 题，${sectionCount} 个板块`}</dd>
          <dt>总分</dt>
          <dd>{formatScore(summary.totalScore)} 分</dd>
          <dt>版式</dt>
          <dd>
            {preset.name} · {summary.columns === 2 ? "双栏" : "单栏"} · {preset.style.pageSize}
          </dd>
          <dt>修改</dt>
          <dd>{formatUpdatedAt(summary.updatedAt)}</dd>
        </dl>
        <div className="paper-details-actions">
          <Link className="btn btn-primary" to={paperPath}>
            继续编辑
          </Link>
          <button
            type="button"
            className="btn"
            disabled={copyPaper.isPending}
            onClick={() => copyPaper.mutate(summary.id, { onSuccess: (copy) => onSelect(copy.id) })}
          >
            复制一份
          </button>
          {teacherMode === "school" && (
            <button
              type="button"
              className="btn paper-assign"
              disabled={summary.questionCount === 0}
              title={summary.questionCount === 0 ? "空卷不能布置为作业" : undefined}
              onClick={() => open("assign")}
            >
              布置为作业
            </button>
          )}
          <Link className="btn" to={`${paperPath}/print`} target="_blank" rel="noopener">
            打印学生卷
          </Link>
          <Link className="btn" to={`${paperPath}/print/answers`} target="_blank" rel="noopener">
            打印答案卷
          </Link>
        </div>
        {copyPaper.error && (
          <p className="form-error" role="alert">
            {describePaperError(copyPaper.error)}
          </p>
        )}
        <div className="paper-details-links">
          <button type="button" className="paper-link-button" onClick={() => open("move")}>
            移动到…
          </button>
          <button type="button" className="paper-link-button" onClick={() => open("rename")}>
            重命名
          </button>
          <button
            type="button"
            className="paper-link-button paper-link-muted"
            disabled={assigned}
            title={assigned ? "已布置为作业，不能删除" : undefined}
            onClick={() => open("delete")}
          >
            删除
          </button>
        </div>
        {assigned && <p className="paper-details-hint">已布置为作业，不能删除</p>}
      </div>

      {dialog === "rename" && (
        <NameDialog
          title="重命名试卷"
          label="试卷名称"
          initialValue={summary.title}
          submitLabel="保存"
          maxLength={PAPER_TITLE_MAX}
          pending={updateMeta.isPending}
          error={updateMeta.error ? describePaperError(updateMeta.error) : null}
          onSubmit={(title) => updateMeta.mutate({ paperId: summary.id, patch: { title } }, { onSuccess: close })}
          onCancel={close}
        />
      )}
      {/* 只在打开时挂载：对话框里的 Toast 需要 UiProviders，也让每次打开都从卷名重新起草。 */}
      {dialog === "assign" && <AssignDialog paper={{ id: summary.id, title: summary.title }} onClose={close} />}
      {dialog === "move" && (
        <MoveDialog
          title={`移动试卷“${summary.title}”`}
          options={moveTargets}
          currentId={summary.folderId}
          pending={updateMeta.isPending}
          error={updateMeta.error ? describePaperError(updateMeta.error) : null}
          onSubmit={(folderId) => updateMeta.mutate({ paperId: summary.id, patch: { folderId } }, { onSuccess: close })}
          onCancel={close}
        />
      )}
      <ConfirmDialog
        open={dialog === "delete"}
        title="删除试卷"
        message={`永久删除试卷“${summary.title}”？此操作无法撤销。`}
        note="题库里的题目不受影响。"
        confirmLabel="删除"
        tone="danger"
        pending={deletePaper.isPending}
        error={deletePaper.error ? describePaperError(deletePaper.error) : null}
        onConfirm={() =>
          deletePaper.mutate(summary.id, {
            onSuccess: () => {
              close();
              onDeleted(summary.id);
            },
          })
        }
        onCancel={close}
      />
    </>
  );
}

export function PaperDetailsPanel(props: PaperDetailsPanelProps) {
  const { summary } = props;
  return (
    <aside aria-label="试卷详情" className="card paper-details">
      {summary ? (
        // 换一份卷 = 换一套对话框与 mutation 状态（上一份的错误不带过来）。
        <Details key={summary.id} {...props} summary={summary} />
      ) : (
        <p className="paper-details-empty">选择一份试卷查看详情</p>
      )}
    </aside>
  );
}
