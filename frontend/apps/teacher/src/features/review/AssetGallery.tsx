/**
 * 图片资产画廊 —— docs/plan/10 §3.7、docs/rebuild/10 §2.4d、验收 29~33。
 *
 * 选中题目的图片缩略图网格。每张图能：切角色（题干图/选项图/解析图）、改绑定的选项字母、
 * 删除，以及成组操作「打散」「重建」。**每张图标明来源**（`pdf_xobject` 精确提取 /
 * `rendered_crop` 降级裁剪，§2.4d）。
 *
 * 三个规则，测试各钉死一条：
 *
 * 1. **切 `option` 自动分配下一个未占用的字母。** 组件派发 `PATCH_ASSET_ROLE` 时**不带**
 *    `optionKey`——分配字母是 reducer 里 `nextOptionKey(question.assets)` 的职责（Task 14 已
 *    实现），组件再算一份就是第二份会漂移的规则。显式绑某个字母才带 `optionKey`。
 * 2. **「重建」把 2~8 个资产按 `bbox.y` 升序一次性分配 `A,B,C…`。** 组件只派发**一条**
 *    `ASSIGN_OPTION_LETTERS`（`assetIds` 就是选中的那组）；排序与字母分配全在 reducer 里，
 *    组件**绝不重算**——`ASSIGN_OPTION_LETTERS` 已按 `bbox.y` 升序（视觉自上而下）实现，
 *    重算一份几何排序正是 Task 14 注释里警告的漂移源。
 * 3. **`answer` 角色的资产绝不作为任何成组操作的副作用被重分类。** 角色变更只可能是教师
 *    显式点某个资产 `<select>` 的直接结果。见下方 `REBUILD` 一段的注释。真正「答案图绝不出现在
 *    学生卷」的强制执行是 12 阶段排版器的职责，不在本阶段；但本组件不得破坏这个不变量。
 * 4. **同一个字母不能绑两张选项图**（验收 31）——绑字母的 `<select>` 把**别的**选项图已占用的
 *    字母禁用掉，只保留当前值可选（服务端数据若已冲突，不动它，由教师显式改）。
 *
 * props-in / callbacks-out：吃一个 `question`、当前选中的 `selectedAssetId`（view state）与
 * `dispatch`，不建 Context（双 Context 拆分与取数/落库是 T18 的事）。
 *
 * 缩略图直接用服务端签名好的 `asset.url`（`QuestionAssetOut.imageUrl` 就是这张**裁剪后**的
 * 资产图，不是整页图），因此不必再套 `CropPreview` 去裁整页。
 *
 * **10e：从待绑定图片绑过来的图**（`looseImagesByAssetId` 里有它，匹配 `boundAssetId`）标「来自待绑定图片」，
 * 「删除」换成「解除绑定」（`onUnbindLooseImage` → `POST …/unbind`，图片回到待绑定、这张图由服务端删掉）——直接删
 * 资产会让那张待绑定图片停在「已绑定」却找不到它的图。
 */

import { useState, type Dispatch } from "react";
import { Image as ImageIcon, Layers, RefreshCw, Trash2, Undo2, Unlink } from "lucide-react";

import {
  OPTION_LETTERS,
  type ReviewAction,
  type ReviewAsset,
  type ReviewAssetRole,
  type ReviewLooseImage,
  type ReviewQuestion,
} from "./reviewMachine";

export interface AssetGalleryProps {
  question: ReviewQuestion;
  /** 当前选中的资产 id（view state）——高亮哪张缩略图。 */
  selectedAssetId?: string | null;
  dispatch: Dispatch<ReviewAction>;
  /** 绑定建出的图 → 那张待绑定图片（10e）；不传＝没有。 */
  looseImagesByAssetId?: ReadonlyMap<string, ReviewLooseImage>;
  /** 「解除绑定」（容器立即落库）。 */
  onUnbindLooseImage?: (looseImageId: string) => void;
  /** 有待绑定图片的请求在路上——「解除绑定」禁用。 */
  looseBusy?: boolean;
}

/** 角色下拉的中文标签（`answer` 特别注明不进学生卷，§2.4d）。 */
const ROLE_LABELS: Record<ReviewAssetRole, string> = {
  question: "题干图",
  option: "选项图",
  answer: "解析图（不进学生卷）",
};

/** 来源标签——把服务端枚举原样写出来，教师能对着规格/日志核对（§2.4d）。 */
const SOURCE_LABELS: Record<string, string> = {
  pdf_xobject: "pdf_xobject · PDF 直提",
  rendered_crop: "rendered_crop · 渲染裁剪",
};

/** 「重建」一次可处理的资产数上限——超过 8 张没有对应的选项字母（与 `OPTION_LETTERS` 一致）。 */
const REBUILD_MIN = 2;
const REBUILD_MAX = 8;

function sourceLabel(asset: ReviewAsset): string {
  return asset.source ? (SOURCE_LABELS[asset.source] ?? asset.source) : "来源未知";
}

export function AssetGallery({
  question,
  selectedAssetId = null,
  dispatch,
  looseImagesByAssetId,
  onUnbindLooseImage,
  looseBusy = false,
}: AssetGalleryProps) {
  /**
   * 「重建」的多选集合——**纯本地 UI 状态**，不进 reducer（它不跨刷新存活，也不是文档数据）。
   *
   * 只记 id；真正参与重建的 id 每次渲染都从当前 `question` 重新筛一遍（见 `rebuildable`），
   * 这样切换题目、或某张图的角色被改成 `answer` 之后，陈旧的勾选会自动失效——不需要 effect。
   */
  const [picked, setPicked] = useState<string[]>([]);

  const togglePick = (assetId: string) => {
    setPicked((current) =>
      current.includes(assetId) ? current.filter((id) => id !== assetId) : [...current, assetId],
    );
  };

  /**
   * 可参与「重建」的资产：勾选过、且角色**不是** `answer`。
   *
   * 不在渲染时给 `answer` 资产画勾选框，是幂等的一道 UI 保险；这里再过滤一次才是真正的不变量
   * 防线——即便某个 `answer` 资产的 id 因为角色刚被改过而残留在 `picked` 里，它也进不了
   * `ASSIGN_OPTION_LETTERS` 的载荷，绝不被顺手重分类成 `option`。
   */
  const rebuildable = question.assets.filter(
    (asset) => asset.role !== "answer" && picked.includes(asset.id),
  );
  const canRebuild = rebuildable.length >= REBUILD_MIN && rebuildable.length <= REBUILD_MAX;

  const changeRole = (asset: ReviewAsset, role: ReviewAssetRole) => {
    // 切 option 时**不传 optionKey**：由 reducer 的 `nextOptionKey` 自动分配下一个未占用的字母。
    // 切 question/answer 时 reducer 把 optionKey 置空。
    dispatch({ type: "PATCH_ASSET_ROLE", questionId: question.id, assetId: asset.id, role });
  };

  const bindOptionKey = (asset: ReviewAsset, optionKey: string) => {
    dispatch({
      type: "PATCH_ASSET_ROLE",
      questionId: question.id,
      assetId: asset.id,
      role: "option",
      optionKey,
    });
  };

  const ungroup = (asset: ReviewAsset) => {
    // 「打散」＝把角色改回 question 并清空 optionKey。没有持久化的分组实体（08b 的几何分组
    // 只是喂给模型的提议），所以它就是 UNGROUP_ASSET 这一条——reducer 里做的正是这两件事。
    dispatch({ type: "UNGROUP_ASSET", questionId: question.id, assetId: asset.id });
  };

  const remove = (asset: ReviewAsset) => {
    dispatch({ type: "REMOVE_ASSET", questionId: question.id, assetId: asset.id });
  };

  const rebuild = () => {
    if (!canRebuild) return;
    // 一条动作搞定：排序（bbox.y 升序）与 A,B,C… 的分配都在 reducer 的 ASSIGN_OPTION_LETTERS
    // 里（Task 14 已实现）。这里绝不自己排一遍几何顺序。
    dispatch({
      type: "ASSIGN_OPTION_LETTERS",
      questionId: question.id,
      assetIds: rebuildable.map((asset) => asset.id),
    });
    // 派发后立刻清空勾选：否则一次成功重建之后勾选框仍停在勾上、按钮仍是可点状态，再点一下
    // 会派发第二条 ASSIGN_OPTION_LETTERS——而那时资产角色已变（选项图），语义完全不同。
    setPicked([]);
  };

  return (
    <section className="question-asset-gallery" aria-label="本题图片">
      <div className="asset-gallery-title">
        <span>
          <ImageIcon size={13} /> 本题图片
        </span>
        <small>{question.assets.length ? `共 ${question.assets.length} 张` : "暂无图片"}</small>
      </div>

      {question.assets.length === 0 ? (
        <p className="asset-gallery-empty">本题没有需要保留为图片的题图或解析图。</p>
      ) : (
        <>
          <div className="asset-group-ops">
            <span className="hint">勾选 2~8 张后按从下往上重建为选项图</span>
            <button
              type="button"
              className="asset-rebuild"
              data-asset-rebuild
              disabled={!canRebuild}
              title={
                canRebuild
                  ? "按上下顺序一次性分配 A、B、C…"
                  : "请选择 2~8 张图片（解析图不参与）"
              }
              onClick={rebuild}
            >
              <RefreshCw size={12} /> 重建选项字母
            </button>
          </div>

          <div className="asset-gallery-cards" data-asset-cards>
            {question.assets.map((asset) => {
              const isOption = asset.role === "option";
              // 别的选项图已占用的字母——绑定时禁用，保证「同一字母不能绑两张」（验收 31）。
              const usedByOthers = new Set(
                question.assets
                  .filter(
                    (item) => item.id !== asset.id && item.role === "option" && item.optionKey,
                  )
                  .map((item) => item.optionKey as string),
              );
              const letterChoices = [...OPTION_LETTERS];
              if (asset.optionKey && !letterChoices.includes(asset.optionKey)) {
                letterChoices.push(asset.optionKey);
              }
              const canPick = asset.role !== "answer";
              const fromLoose = looseImagesByAssetId?.get(asset.id);

              return (
                <div
                  key={asset.id}
                  className={`asset-card${selectedAssetId === asset.id ? " active" : ""}`}
                  data-asset-id={asset.id}
                  data-asset-role={asset.role}
                  data-asset-source={asset.source ?? ""}
                >
                  <button
                    type="button"
                    className="asset-card-hit"
                    aria-label={`定位图片 第 ${asset.page ?? "?"} 页`}
                    onClick={() =>
                      dispatch({ type: "SELECT_ASSET", questionId: question.id, assetId: asset.id })
                    }
                  >
                    {asset.url ? (
                      <img className="asset-card-image" src={asset.url} alt={asset.label || "题目图片"} />
                    ) : (
                      <span className="asset-thumb-placeholder">无预览</span>
                    )}
                    <span className="asset-card-meta">
                      <b>
                        {ROLE_LABELS[asset.role]}
                        {isOption && asset.optionKey ? ` ${asset.optionKey}` : ""}
                      </b>
                      <small>
                        第 {asset.page ?? "?"} 页 · {sourceLabel(asset)}
                        {fromLoose ? " · 来自待绑定图片" : ""}
                      </small>
                    </span>
                  </button>

                  <div className="asset-card-controls">
                    <label className="asset-role-field">
                      <span>用途</span>
                      <select
                        data-asset-role-select
                        aria-label={`图片用途 第 ${asset.page ?? "?"} 页`}
                        value={asset.role}
                        onChange={(event) => changeRole(asset, event.target.value as ReviewAssetRole)}
                      >
                        {(Object.keys(ROLE_LABELS) as ReviewAssetRole[]).map((role) => (
                          <option key={role} value={role}>
                            {ROLE_LABELS[role]}
                          </option>
                        ))}
                      </select>
                    </label>

                    {isOption ? (
                      <label className="asset-option-field">
                        <span>字母</span>
                        <select
                          data-asset-option-select
                          aria-label={`绑定选项字母 第 ${asset.page ?? "?"} 页`}
                          value={asset.optionKey ?? ""}
                          onChange={(event) => bindOptionKey(asset, event.target.value)}
                        >
                          {letterChoices.map((letter) => (
                            <option
                              key={letter}
                              value={letter}
                              disabled={letter !== asset.optionKey && usedByOthers.has(letter)}
                            >
                              {letter}
                              {usedByOthers.has(letter) ? "（已占用）" : ""}
                            </option>
                          ))}
                        </select>
                      </label>
                    ) : null}

                    <div className="asset-card-actions">
                      {isOption ? (
                        <button
                          type="button"
                          data-asset-ungroup
                          title="打散：改回题干图并解绑选项字母"
                          onClick={() => ungroup(asset)}
                        >
                          <Unlink size={12} /> 打散
                        </button>
                      ) : null}
                      {fromLoose && onUnbindLooseImage ? (
                        <button
                          type="button"
                          data-asset-unbind={fromLoose.id}
                          disabled={looseBusy}
                          title="解除绑定：图片回到「待绑定」，可以重新绑到别的题或忽略"
                          onClick={() => onUnbindLooseImage(fromLoose.id)}
                        >
                          <Undo2 size={12} /> 解除绑定
                        </button>
                      ) : (
                        <button
                          type="button"
                          className="danger"
                          data-asset-remove
                          title="删除这张图片"
                          onClick={() => remove(asset)}
                        >
                          <Trash2 size={12} /> 删除
                        </button>
                      )}
                    </div>
                  </div>

                  {/*
                    勾选框只给非 answer 资产——「重建」会让被选中的资产变成 option（也就是进入
                    学生卷），answer 资产绝不能因为这种成组操作被顺手改角色（本文件头的不变量 3）。
                    不渲染勾选框是 UI 层的显式拒绝，真正的防线是上面 `rebuildable` 的过滤。
                  */}
                  {canPick ? (
                    <label className="asset-pick">
                      <input
                        type="checkbox"
                        data-asset-pick
                        checked={picked.includes(asset.id)}
                        onChange={() => togglePick(asset.id)}
                      />
                      <Layers size={11} /> 参与重建
                    </label>
                  ) : (
                    <small className="asset-pick-locked">解析图不参与重建</small>
                  )}
                </div>
              );
            })}
          </div>
        </>
      )}
    </section>
  );
}
