/**
 * 共用材料面板 —— docs/rebuild/10d §三「材料作为节标题下一级的分组头，可编辑正文；拆开 / 移出」。
 *
 * 选中列表里的材料头（或页面上的蓝框）时，右栏换成这个面板：
 *
 * - **正文**：一个多行文本框，点「保存正文」才 `PATCH {content}`（不逐键落库）。服务端回执替换本地
 *   材料；教师没改动草稿时，刷新回来的新正文会直接跟进（草稿≠基线时保留草稿）。
 * - **成员**：按 `material_order` 列出，每道一行：点题号＝选中并定位那道题；「移出」＝`PATCH` 去掉它
 *   后的完整 `questionIds`。**最后一道题不能移出**（服务端不允许成员为空）——那一行换成「拆开」。
 * - **拆开**：`DELETE`（容器先弹确认），材料正文删掉，成员回到普通题。
 *
 * - **材料的图**（10e 决策 34）：`material.assets` 的缩略图；由待绑定图片绑过来的（匹配 `boundAssetId`）带
 *   「解除绑定」（→ `unbind`，图片回到待绑定）。组卷时随材料组印一次，不复制到每道小题。
 *
 * props-in / callbacks-out：落库与确认都在容器（`ReviewPage`）里，本组件只管草稿与按钮状态。容器用
 * `key={material.id}` 挂载它，换一则材料草稿就重置。
 */

import { useState } from "react";
import { ArrowLeft, Image as ImageIcon, Layers, LogOut, Save, Scissors, Undo2 } from "lucide-react";
import { typeLabels } from "@jianti/domain";

import type { ReviewLooseImage, ReviewMaterial, ReviewMaterialOrigin, ReviewQuestion } from "./reviewMachine";

export interface MaterialEditorProps {
  material: ReviewMaterial;
  sectionLabel: string;
  /** 成员题（按 `material_order`；本地找不到的 id 已被略过）。 */
  members: ReviewQuestion[];
  /** 有材料请求在路上——按钮一律禁用，防止连点。 */
  busy?: boolean;
  onSaveContent: (content: string) => void;
  onRemoveMember: (questionId: string) => void;
  onSplit: () => void;
  onSelectQuestion: (questionId: string) => void;
  /** 回到题目编辑器（清掉材料选中）。 */
  onClose: () => void;
  /** 绑定建出的图 → 那张待绑定图片（10e）；不传＝没有。 */
  looseImagesByAssetId?: ReadonlyMap<string, ReviewLooseImage>;
  /** 「解除绑定」（容器立即落库）。 */
  onUnbindLooseImage?: (looseImageId: string) => void;
}

/** 材料来源的中文说明（服务端 `MaterialOrigin`）。 */
const ORIGIN_LABELS: Record<ReviewMaterialOrigin, string> = {
  leading: "节首正文",
  instruction: "按说明指定的范围",
  between: "题间长段正文",
  manual: "教师设定",
};

export function MaterialEditor({
  material,
  sectionLabel,
  members,
  busy = false,
  onSaveContent,
  onRemoveMember,
  onSplit,
  onSelectQuestion,
  onClose,
  looseImagesByAssetId,
  onUnbindLooseImage,
}: MaterialEditorProps) {
  const [draft, setDraft] = useState(material.content);
  // 服务端正文变了（保存回执 / 刷新）：草稿没动过就跟进，动过就保留教师正在写的内容。
  const [base, setBase] = useState(material.content);
  if (material.content !== base) {
    setBase(material.content);
    if (draft === base) setDraft(material.content);
  }
  const dirty = draft !== material.content;
  const lastMember = members.length <= 1;

  return (
    <aside className="editor-panel material-editor" aria-label="共用材料" data-material-editor={material.id}>
      <div className="material-editor-head">
        <button type="button" className="btn btn-small" data-material-close onClick={onClose}>
          <ArrowLeft size={13} /> 返回题目
        </button>
        <div className="material-editor-title">
          <span className="eyebrow">
            <Layers size={12} /> 共用材料
          </span>
          <h2>
            {sectionLabel} · {material.questionIds.length} 道小题
          </h2>
          <small>来源：{ORIGIN_LABELS[material.origin] ?? material.origin}</small>
        </div>
      </div>

      <label className="edit-field">
        <span>
          材料正文 {dirty ? <em data-material-dirty>未保存</em> : null}
        </span>
        <textarea
          aria-label="材料正文"
          rows={8}
          value={draft}
          onChange={(event) => setDraft(event.target.value)}
        />
      </label>
      <div className="material-editor-actions">
        <button
          type="button"
          className="btn btn-small btn-primary"
          data-material-save
          disabled={!dirty || busy}
          onClick={() => onSaveContent(draft)}
        >
          <Save size={13} /> 保存正文
        </button>
      </div>

      {material.assets.length > 0 ? (
        <div className="material-assets" data-material-assets>
          <span className="field-label">
            <span>
              <ImageIcon size={12} /> 材料的图
            </span>
            <small>共 {material.assets.length} 张 · 组卷时随材料印一次</small>
          </span>
          <ul>
            {material.assets.map((asset) => {
              const fromLoose = looseImagesByAssetId?.get(asset.id);
              return (
                <li key={asset.id} data-material-asset={asset.id}>
                  {asset.url ? (
                    <img src={asset.url} alt={`材料的图 第 ${asset.pageNumber} 页`} />
                  ) : (
                    <span className="asset-thumb-placeholder">无预览</span>
                  )}
                  <small>第 {asset.pageNumber} 页</small>
                  {fromLoose && onUnbindLooseImage ? (
                    <button
                      type="button"
                      data-material-asset-unbind={fromLoose.id}
                      disabled={busy}
                      title="解除绑定：图片回到「待绑定」，可以重新绑到别处或忽略"
                      onClick={() => onUnbindLooseImage(fromLoose.id)}
                    >
                      <Undo2 size={12} /> 解除绑定
                    </button>
                  ) : null}
                </li>
              );
            })}
          </ul>
        </div>
      ) : null}

      <div className="material-members">
        <span className="field-label">成员小题（按原卷顺序）</span>
        <ol>
          {members.map((question) => (
            <li key={question.id} data-material-member={question.id}>
              <button
                type="button"
                className="material-member-jump"
                title="选中并定位这道题"
                onClick={() => onSelectQuestion(question.id)}
              >
                <b>第 {question.number} 题</b>
                <small>{typeLabels[question.type]}</small>
              </button>
              {lastMember ? (
                <button
                  type="button"
                  className="material-member-split"
                  data-material-member-split
                  disabled={busy}
                  title="材料至少要有一道小题；要解散这则材料请拆开"
                  onClick={onSplit}
                >
                  <Scissors size={12} /> 拆开
                </button>
              ) : (
                <button
                  type="button"
                  data-material-member-remove
                  disabled={busy}
                  title="把这道题移出共用材料（题目本身不受影响）"
                  onClick={() => onRemoveMember(question.id)}
                >
                  <LogOut size={12} /> 移出
                </button>
              )}
            </li>
          ))}
        </ol>
        {lastMember ? (
          <p className="hint material-last-member-hint">只剩最后一道小题，不能再移出；要解散请「拆开」。</p>
        ) : null}
      </div>

      <div className="material-editor-danger">
        <button type="button" className="btn btn-small danger" data-material-split disabled={busy} onClick={onSplit}>
          <Scissors size={13} /> 拆开共用材料
        </button>
        <small>材料正文会删除，小题回到普通题，题目本身不受影响。</small>
      </div>
    </aside>
  );
}
