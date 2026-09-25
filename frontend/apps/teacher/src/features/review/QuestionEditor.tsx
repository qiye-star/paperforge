/**
 * 右侧题目编辑器 —— docs/plan/10 §3.1/§3.6、docs/rebuild/10 §2.4c。
 *
 * 一题的全部可编辑字段（题号/题型/题干/选项/答案/解析/分值/所属分节）、文本字段的 `MathText`
 * 预览、跨页 region 标签、**框选范围的数值微调**与**跨页补框入口**，以及标签选择器。字段编辑
 * 一律 dispatch `PATCH_QUESTION_FIELD`（选项数组整体替换值），换节 dispatch
 * `MOVE_QUESTION_TO_SECTION`——**本组件不做任何客户端题号冲突预检**，服务端的
 * (document, section, number) 唯一约束是权威（409 由上层内联展示）。
 *
 * **框选的两条入口都在这里**（docs/plan/10 §3.3）：
 *
 * - 跨页 region 标签旁的「从第 N 页开始框选」/「前一页」/「后一页」派发 `ADD_REGION`
 *   （`pageNumbers` 给出文档首末页，框的默认位置由 reducer 的 `defaultRegionBBox` 算）。
 * - x/y/宽/高 四个 `step={0.1}` 的数值输入派发**与拖拽完全相同的 `PATCH_BOX`**，钳制也走
 *   `@jianti/domain` 的 `applyMove`/`applyResize`——这正是 boxMath 文档里说的「从根上消除
 *   『拖拽结果和手动输入对不上』这一整类 bug」。
 *
 * **标签目录**（docs/rebuild/10 §2.4c）＝ `@jianti/domain` 的 `presetTags(subject, stage)`
 * （按**本节学科**推导，`stage` 由文档年级推）∪ 本租户已有标签（`useTags()`，`GET /tags`）。
 * 改节学科后，`section.subject` 变 → 预设侧**重新推导**（验收 27/37）；租户侧不随学科变，
 * 不需要重新请求。**标签只能从这份目录里选**（验收 28）——没有自由输入框，可点的候选即
 * 「预设 ∪ 租户已有」。挂/摘标签按**名字**整体替换：先 dispatch `ADD_TAG`/`REMOVE_TAG`
 * 改本地状态，再调 `useSetQuestionTags`（`PUT /questions/{id}/tags`）落库。落定后回调
 * `onTagsSettled` 让容器收起脏标记（标签不在 PATCH 差异清单里，脏标记清不掉），失败则**回滚**
 * 这次本地乐观改动并提示重试（回滚后标签回到候选列表，一次点击即重试）。
 *
 * props-in / callbacks-out：题目/分节/年级与 `dispatch` 从 props 进；标签的取数与落库走
 * api-client 的查询钩子（TanStack Query，不是 Context——双 Context 拆分是 T18 的事）。
 */

import { useRef, type Dispatch } from "react";
import { Plus, Sparkles, Tag, X } from "lucide-react";
import {
  applyMove,
  applyResize,
  stageFromGrade,
  presetTags,
  typeLabels,
  type Box,
} from "@jianti/domain";
import { MathText } from "@jianti/ui";
import { useSetQuestionTags, useTags } from "@jianti/api-client";

import {
  type ReviewAction,
  type ReviewEditableField,
  type ReviewQuestion,
  type ReviewSection,
  type TagCatalogEntry,
} from "./reviewMachine";

export interface QuestionEditorProps {
  question: ReviewQuestion;
  /** 题目所属分节——决定标签目录的预设侧（学科）与「移动到分节」的当前值。 */
  section: ReviewSection;
  /** 全部分节——「移动到分节」下拉的候选。 */
  sections: ReviewSection[];
  /** 文档年级——`stageFromGrade` 推学段。 */
  grade: string | null;
  dispatch: Dispatch<ReviewAction>;
  /** 文档的全部页码（升序）——「前一页/后一页」补框入口靠首末页判断有没有下一页可加。 */
  pageNumbers: readonly number[];
  /** 当前页码——无框选时的补框落点，也是数值输入要改的那一段框所在页。 */
  currentPage: number;
  /** 当前编辑对象是 region 还是 asset——决定数值输入改的是哪一份 bbox。 */
  boxMode: "region" | "asset";
  /** `boxMode === "asset"` 时被选中的资产 id。 */
  selectedAssetId: string | null;
  /**
   * 标签落库**落定**后（成功，或失败且本地已回滚）通知容器收起这一题的脏标记。
   *
   * `ADD_TAG`/`REMOVE_TAG` 走 `editQuestion` 会把题标脏，但标签**不在** `buildQuestionPatch`
   * 的差异清单里（它走 `PUT /questions/{id}/tags`）——纯标签改动在保存内核里算不出任何待发请求，
   * 也就永远走不到"清脏"分支。脏标记只能由容器在这里显式收。可选：不传时行为退回"标脏但不落库
   * 之外的编排"（组件单测与旧调用点不受影响）。
   */
  onTagsSettled?: (questionId: string) => void;
}

/**
 * 数值输入改一个字段 → 与拖拽同规则的框。
 *
 * 每个字段只走它对应的那条钳制：改原点用 `applyMove`（不挪尺寸）、改尺寸用 `applyResize`
 * （不挪原点）——**不做**"一次过把四个值一起 clamp"那种写法，因为拖动与缩放对边界的处理本来就
 * 不同（缩放绝不移动左上角），混在一起会让同一个输入值在两条路径上落出不同的框。
 */
function clampEditedBox(box: Box, field: keyof Box, value: number): Box {
  switch (field) {
    case "x":
      return applyMove(box, value - box.x, 0);
    case "y":
      return applyMove(box, 0, value - box.y);
    case "width":
      return applyResize(box, value - box.width, 0);
    case "height":
      return applyResize(box, 0, value - box.height);
  }
}

/** 四个数值输入的展示顺序与标签（照旧实现：宽/高/X/Y）。 */
const BOX_FIELDS: ReadonlyArray<{ field: keyof Box; label: string }> = [
  { field: "width", label: "宽" },
  { field: "height", label: "高" },
  { field: "x", label: "X" },
  { field: "y", label: "Y" },
];

/** 标签落库失败的文案：`ApiError.message` 就是给人看的 `detail`（判断只走 code，此处仅呈现）。 */
function tagErrorMessage(error: unknown): string {
  return error instanceof Error && error.message ? error.message : "标签保存失败，请稍后重试";
}

export function QuestionEditor({
  question,
  section,
  sections,
  grade,
  dispatch,
  pageNumbers,
  currentPage,
  boxMode,
  selectedAssetId,
  onTagsSettled,
}: QuestionEditorProps) {
  const { data: tenantTags = [] } = useTags();
  const setQuestionTags = useSetQuestionTags(question.id);

  const patch = (field: ReviewEditableField, value: unknown) =>
    dispatch({ type: "PATCH_QUESTION_FIELD", questionId: question.id, field, value });

  // 标签目录的预设侧：随本节学科 + 文档学段重新推导（改学科即变）。
  const presets = presetTags(section.subject ?? "", stageFromGrade(grade));
  const catalog: TagCatalogEntry[] = [
    ...presets.map((name) => ({ name, isPreset: true })),
    ...tenantTags
      .map((tag) => tag.name)
      .filter((name) => !presets.includes(name))
      .map((name) => ({ name, isPreset: false })),
  ];
  const attached = new Set(question.tags);
  // 目录本身很短（预设几十 + 租户用过几十），不做人为截断——一旦截断，排在预设之后的
  // 租户标签可能被挤掉，"预设 ∪ 已有"的并集就看不全了。
  const suggestions = catalog.filter((entry) => !attached.has(entry.name));

  // 当前标签的**实时**镜像：mutation 的失败回调要按"此刻还剩哪枚标签"决定回滚哪一枚，
  // 而不是点击那一刻闭包里捕获的旧数组（否则连续两次挂/摘会互相踩）。
  const tagsRef = useRef(question.tags);
  tagsRef.current = question.tags;

  // 落定（成功，或失败且已回滚本地）→ 让容器收起脏标记。标签不在 PATCH 差异里，清脏只能走这里。
  const settleTags = () => onTagsSettled?.(question.id);

  // 标签只能从目录里选（验收 28「标签只能从该学段学科的目录中选」）——没有自由输入，
  // 所以 attachTag 的入参只可能是 suggestions 里的一个名字。
  const attachTag = (name: string) => {
    if (!name || attached.has(name)) return;
    dispatch({ type: "ADD_TAG", questionId: question.id, tag: name });
    setQuestionTags.mutate([...question.tags, name], {
      onSuccess: settleTags,
      onError: () => {
        // 落库失败 → **回滚**这一枚本地乐观改动，让它重新回到 suggestions。不回滚的话它已被
        // `attached` 过滤掉，教师眼前只剩"删掉它"这一个动作，而删掉又会把"删"写回服务端——
        // 于是重试被彻底堵死（评审指出的一点）。回滚后：一个点击就是重试。
        if (tagsRef.current.includes(name)) {
          dispatch({ type: "REMOVE_TAG", questionId: question.id, tag: name });
        }
        settleTags();
      },
    });
  };
  const detachTag = (name: string) => {
    dispatch({ type: "REMOVE_TAG", questionId: question.id, tag: name });
    setQuestionTags.mutate(question.tags.filter((tag) => tag !== name), {
      onSuccess: settleTags,
      onError: () => {
        // 摘标签失败同理：挂回去，恢复可重试的状态。
        if (!tagsRef.current.includes(name)) {
          dispatch({ type: "ADD_TAG", questionId: question.id, tag: name });
        }
        settleTags();
      },
    });
  };

  const options = question.options ?? [];
  const showOptions = question.type === "single" || question.type === "multiple";

  // 跨页补框：文档首末页决定「前一页/后一页」还有没有可加的一页（旧实现的三分支）。
  const pages = [...pageNumbers].sort((a, b) => a - b);
  const firstPage = pages[0] ?? 1;
  const lastPage = pages.at(-1) ?? 1;
  const regionPages = question.regions.map((region) => region.pageNumber);
  const minRegionPage = regionPages.length > 0 ? Math.min(...regionPages) : null;
  const maxRegionPage = regionPages.length > 0 ? Math.max(...regionPages) : null;

  // 数值输入改的是「当前正在编辑的那个框」——与舞台上可拖动的那一个同源（asset 优先，
  // 否则当前页的 region），这样输入框里的数字与画面上的框永远指的是同一个东西。
  const selectedAsset =
    boxMode === "asset" && selectedAssetId
      ? question.assets.find((asset) => asset.id === selectedAssetId)
      : undefined;
  const currentRegion = question.regions.find((item) => item.pageNumber === currentPage);
  const editableBox: Box | undefined = selectedAsset ? selectedAsset.bbox : currentRegion?.bbox;

  const addRegion = (pageNumber: number) =>
    dispatch({ type: "ADD_REGION", questionId: question.id, pageNumber });

  return (
    <aside className="editor-panel">
      <div className="editor-head">
        <div className="editor-title">
          <span className="eyebrow">
            <Sparkles size={12} /> AI 提取结果
          </span>
          <h2>
            第 {question.number} 题 · {typeLabels[question.type]}
          </h2>
        </div>
        <div className="model-assessment">
          <span className={question.needsHumanReview ? "needs-review" : "clear"}>
            {question.needsHumanReview ? "需人工核查" : "模型明确"}
          </span>
          <span className="confidence-score">
            <b>{Math.round(question.confidence * 100)}%</b>
            <small>置信度</small>
          </span>
        </div>
      </div>

      <div className="two-fields">
        <label className="edit-field">
          <span>题号</span>
          <input
            type="text"
            aria-label="题号"
            value={question.number}
            onChange={(event) => patch("number", event.target.value)}
          />
        </label>
        <label className="edit-field">
          <span>分值</span>
          <input
            type="number"
            aria-label="分值"
            value={question.score}
            onChange={(event) => patch("score", event.target.value)}
          />
        </label>
      </div>

      <div className="two-fields">
        <label className="edit-field">
          <span>题型</span>
          <select
            aria-label="题型"
            value={question.type}
            onChange={(event) => patch("type", event.target.value)}
          >
            {Object.entries(typeLabels).map(([value, label]) => (
              <option key={value} value={value}>
                {label}
              </option>
            ))}
          </select>
        </label>
        <label className="edit-field">
          <span>所属分节</span>
          <select
            aria-label="所属分节"
            value={question.sectionId}
            onChange={(event) =>
              dispatch({
                type: "MOVE_QUESTION_TO_SECTION",
                questionId: question.id,
                sectionId: event.target.value,
              })
            }
          >
            {sections.map((item) => (
              <option key={item.id} value={item.id}>
                {item.label}
              </option>
            ))}
          </select>
        </label>
      </div>

      <label className="edit-field">
        <span>题干</span>
        <textarea
          aria-label="题干"
          rows={3}
          value={question.stem}
          onChange={(event) => patch("stem", event.target.value)}
        />
      </label>
      <div className="render-preview">
        <span className="render-preview-label">题干预览</span>
        {question.stem.trim() ? <MathText text={question.stem} /> : <em>暂无题干内容</em>}
      </div>

      {showOptions ? (
        <div className="option-editor">
          <span className="field-label">选项</span>
          {options.length === 0 ? (
            <p className="hint">本题还没有选项</p>
          ) : (
            options.map((option) => (
              <label key={option.key}>
                <b>{option.key}</b>
                <input
                  type="text"
                  aria-label={`选项 ${option.key}`}
                  value={option.content}
                  onChange={(event) =>
                    patch(
                      "options",
                      options.map((item) =>
                        item.key === option.key ? { ...item, content: event.target.value } : item,
                      ),
                    )
                  }
                />
              </label>
            ))
          )}
        </div>
      ) : null}

      <label className="edit-field">
        <span>答案</span>
        <textarea
          aria-label="答案"
          rows={2}
          value={question.answer}
          onChange={(event) => patch("answer", event.target.value)}
        />
      </label>
      <div className="render-preview">
        <span className="render-preview-label">答案预览</span>
        {question.answer.trim() ? <MathText text={question.answer} /> : <em>暂无答案</em>}
      </div>

      <label className="edit-field">
        <span>解析</span>
        <textarea
          aria-label="解析"
          rows={5}
          value={question.analysis}
          onChange={(event) => patch("analysis", event.target.value)}
        />
      </label>
      <div className="render-preview analysis-render-preview">
        <span className="render-preview-label">解析渲染预览</span>
        <div className="analysis-render-scroll" tabIndex={0}>
          {question.analysis.trim() ? <MathText text={question.analysis} /> : <em>暂无解析内容</em>}
        </div>
      </div>

      {/* 跨页 region 标签：每段标出页码，第一段（regions[0]）是主页面（题目的 page/bbox 取自它）。 */}
      <div className="cross-page-regions">
        <div className="region-label-head">
          <span>框选范围</span>
          <small>{question.regions.length ? `共 ${question.regions.length} 段` : "尚未框选"}</small>
        </div>
        <div className="region-chips">
          {question.regions.map((region, index) => (
            <button
              type="button"
              key={region.id}
              className={`region-chip${index === 0 ? " primary" : ""}`}
              onClick={() => dispatch({ type: "SET_CURRENT_PAGE", pageNumber: region.pageNumber })}
            >
              第 {region.pageNumber} 页
              {index === 0 ? <em className="region-primary-badge">主页</em> : null}
            </button>
          ))}
          {/*
            跨页补框入口（旧 `ReviewWorkspace` 的三分支）：
            ① 还没有任何框 → 从当前页开始框；② 已有框且首段之前还有页 → 前一页；
            ③ 已有框且末段之后还有页 → 后一页。默认框由 reducer 的 `defaultRegionBBox` 算
            （首页上方 / 更早的页在下方），框的位置因此与旧系统一致。
          */}
          {minRegionPage === null ? (
            <button
              type="button"
              className="add-region-chip"
              data-add-region
              onClick={() => addRegion(currentPage)}
            >
              <Plus size={11} /> 从第 {currentPage} 页开始框选
            </button>
          ) : null}
          {minRegionPage !== null && minRegionPage > firstPage ? (
            <button
              type="button"
              className="add-region-chip"
              data-add-region-prev
              onClick={() => addRegion(minRegionPage - 1)}
            >
              <Plus size={11} /> 前一页
            </button>
          ) : null}
          {maxRegionPage !== null && maxRegionPage < lastPage ? (
            <button
              type="button"
              className="add-region-chip"
              data-add-region-next
              onClick={() => addRegion(maxRegionPage + 1)}
            >
              <Plus size={11} /> 后一页
            </button>
          ) : null}
          {question.regions.length === 0 ? <p className="hint">本题还没有框选范围</p> : null}
        </div>
      </div>

      {/*
        框选数值微调 —— 与拖拽**同一个** `PATCH_BOX`，钳制也走同一对 domain 函数
        （`applyMove`/`applyResize`），所以「拖出来的框」与「手输的框」不可能对不上。
      */}
      {editableBox ? (
        <div className="bbox-editor">
          <span className="field-label">
            {selectedAsset ? "选中图片的框" : `第 ${currentPage} 页题目范围`}（百分比）
          </span>
          <div className="bbox-grid">
            {BOX_FIELDS.map(({ field, label }) => (
              <label key={field}>
                <span>{label}</span>
                <input
                  type="number"
                  min={0}
                  max={100}
                  step={0.1}
                  aria-label={`框选 ${label}`}
                  value={editableBox[field].toFixed(1)}
                  onChange={(event) => {
                    const next = clampEditedBox(editableBox, field, Number(event.target.value));
                    dispatch({ type: "PATCH_BOX", box: next });
                  }}
                />
                <i>%</i>
              </label>
            ))}
          </div>
        </div>
      ) : null}

      <div className="tag-editor">
        <span className="field-label">
          <Tag size={13} /> 标签
        </span>
        <div className="tag-list">
          {question.tags.map((tag) => (
            <button type="button" key={tag} onClick={() => detachTag(tag)}>
              {tag}
              <X size={11} />
            </button>
          ))}
          {question.tags.length === 0 ? <small className="hint">本题还没有标签</small> : null}
        </div>
        <div className="tag-suggestions">
          {suggestions.map((entry) => (
            <button type="button" key={entry.name} onClick={() => attachTag(entry.name)}>
              {entry.name}
              {!entry.isPreset ? <i>自定义</i> : null}
            </button>
          ))}
        </div>
        {/*
          标签落库失败必须**说出来**（旧实现静默吞掉：标签在界面上出现了，刷新才发现没存上）。
          注意 `ADD_TAG`/`REMOVE_TAG` 经 `editQuestion` 是**会**标脏的（此前注释写成"不标脏"，
          与 reducer 事实不符）——但标签不在 `buildQuestionPatch` 的差异清单里，脏标记由容器在
          落定后显式收（`onTagsSettled`）。失败时本地乐观改动已被 `attachTag`/`detachTag` 回滚，
          所以这里的文案要告诉教师"可以再点一次"。
        */}
        {setQuestionTags.isError ? (
          <p className="editor-inline-error" role="alert" data-tag-error>
            {tagErrorMessage(setQuestionTags.error)}
            <span className="tag-retry-hint">已还原这次改动，可重新点选该标签重试。</span>
          </p>
        ) : null}
      </div>
    </aside>
  );
}
