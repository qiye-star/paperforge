# 界面审计工具（09c §11）

用 DevTools 协议驱动本机浏览器，在真实登录会话里对工作台 / 题库 / 审核台 / 设置页做一遍静态检查：
横向溢出、文字裁切、控件重叠、字号 / 字重、界面文案里出现「AI」、朱红只用在「需要老师处理」、
文字对比度、原生 `<select>`、原生 `alert/confirm/prompt` 调用、（可选）减少动态效果下的残留动画、
减少透明度下的残留磨砂。

## 前提

- 本机 `docker compose`（或等价的后端 + 前端 dev server）已经起着，`--base` 指向的地址能打开登录页。
- 教师账号能登录（access token 只在内存里，整页刷新会退出登录，所以本工具全程只做站内跳转）。
- 本机装有 Edge 或 Chrome；找不到时设置环境变量 `CHROMIUM_EXECUTABLE_PATH` 指向可执行文件。

## 命令

```bash
# 在 frontend/ 下
node --check tools/ui-audit/run.mjs        # 只做语法检查，不启动浏览器
node tools/ui-audit/run.mjs --base http://localhost --out tools/ui-audit/out
node tools/ui-audit/run.mjs --base http://localhost --out tools/ui-audit/out \
  --sizes 1280x800,1366x768,1440x900,1920x1080 --themes light,dark \
  --states workbench,bank,bank-edit,review,models,usage

# 接管一个已经在跑、教师已经登录好的 Chromium/Edge（该窗口需以 --remote-debugging-port=<port> 启动），
# 不再另外弹出新窗口、不用重新登录：
node tools/ui-audit/run.mjs --attach 9222 --base http://localhost --out tools/ui-audit/out
```

运行后（不带 `--attach` 时）会打开一个**有界面**的独立浏览器窗口（独立的 `--user-data-dir`，不影响你平时用
的浏览器 profile），打印「请在打开的浏览器窗口里登录」，脚本轮询等待应用外壳出现（即登录完成），随后接管：
切视口尺寸、切 `prefers-color-scheme`，六个静态状态各点一次站内链接，每个组合跑一次 `__uiAudit.run` 并截图。
最后再用 `prefers-reduced-motion` / `prefers-reduced-transparency` 各状态跑一次（检查 7）。退出码：有发现 →
1，全部通过 → 0，脚本自身出错 → 2。

带 `--attach <port>` 时，脚本不启动浏览器，而是连到 `127.0.0.1:<port>` 的 DevTools 端点，取其中 URL 以
`--base` 开头的那个标签页——用你自己已经登录好的窗口（`msedge.exe --remote-debugging-port=9222` 或同款
Chrome 参数手动起一个）。这种情况下如果页面已经在应用外壳里，或者恰好停在审核台这个脱离外壳的全屏路由上，
就直接跳过「请登录」的等待。

站内跳转（`go`）现在会自动处理审核台之后的下一步：审核台没有侧栏，目标链接当下点不到时，脚本会先点审核台
自带的返回链接（标题「返回上传工作台」的 `a[href="/"]`）回到应用外壳，再轮询最多 ~3s 等目标链接出现后点
击；找不到才报错。全程仍然只做站内 `<a>` 点击，不做整页刷新（access token 只在内存里，刷新会退出登录）。

任何一步失败（找不到链接、审计脚本抛错等）都不会中断整轮跑——该组合会被记成一条
`{ state, viewport, theme, error }` 写进 `report.json`（`report.json` 现在是每跑完一个组合就落一次盘，不
是全部跑完才写，中途中断也能看到已经跑过的结果），随后站内跳回工作台，继续下一个组合。

`--upload` 目前只是预留在文档里的开关，本任务不实现「开始上传」这一步真正的文件选择与上传（避免往本机
题库写测试文档）；真要覆盖上传状态，由 T16 在浏览器里手动走一遍再单独跑一次 `__uiAudit.run()`。

## 输出

- `out/report.json`：每个组合一条 `AuditReport`（`url`/`viewport`/`theme`/`state`/`checks`），或者（该组合
  跑失败时）一条 `{ state, viewport, theme, error }`，`checks` 下
  12 类检查各是一个 `Finding[]`（`{ selector, detail }`），空数组即通过。
- `out/<state>-<宽>x<高>-<主题>.png`：对应组合的整页截图，供人工复核用。

## 规格 11.2 里 `run.mjs` 不覆盖的部分

规格「脚本流程」里导入选文件与配对、切页签、四个下拉各选一次、勾选 → 移动 → 删除（取消）、新建文件夹
（取消）、编辑 → 改题干 → 放弃、对照翻页与缩放、切外观、收起侧栏 → 浮出，由 T16 在浏览器里按清单
手动 / 半自动走完，每一步之后调用一次 `__uiAudit.run()`（重点看 `dialogCalls` 与 `nativeSelect` 两项：
非空即违规）。`run.mjs` 只负责六个静态状态 × 尺寸 × 主题的矩阵，是长期可重跑的回归检查，不是完整验收。

## 运行测试

```bash
# 在 frontend/ 下
node --test tools/ui-audit/audit.test.mjs
```

`happy-dom` 不是 `tools/` 自己的依赖，`frontend/node_modules` 里解析不到它，且 Node 的 ESM 解析器不认
`NODE_PATH`（那只对 CommonJS `require` 有效）。`packages/ui`（走 vitest + happy-dom）已经装了这个版本，
测试直接用相对路径 `../../packages/ui/node_modules/happy-dom/lib/index.js` 导入，不必再装一份，也不用
设置环境变量。如果哪天 `packages/ui` 换掉了 happy-dom 或删掉了这个依赖，这条相对路径会跟着失效——报错时
按 `packages/ui/node_modules/happy-dom` 是否还在决定是换路径还是给 `tools/ui-audit` 单独装一份。

测试覆盖 `audit.js` 里的颜色解析与数学（`parseColor`/`blend`/`contrast`）、底色合成
（`compositeBackdrops`）与「谁盖住谁」的判定（`coveringControl`，用 happy-dom 的 DOM 树测 `closest`/`contains`）；
依赖真实布局的部分（`getBoundingClientRect`/`elementFromPoint`/`checkVisibility`）靠 T16 对真实页面跑
`run.mjs` 来验证——`happy-dom` 没有布局引擎。

## 白名单维护规则（`attention-allow.json`）

朱红（`--attention` / `--attention-text` / `--attention-soft` / `--attention-line`）只给「需要老师处理」
（决策 46）：待审 / 冲突题号与文档、冲突题框、无答案、漏题检查、待绑定图片、需人工核查、学科待确认、
危险按钮、错误提示。`checkAttention` 会扫全页用到这四个变量的元素，`allow` 里的选择器（`element.closest`
匹配即放行）就是「已确认属于这九类之一」的清单。

新增一处红色用法时：

```bash
grep -rnE "var\(--attention" frontend/packages/ui/src/styles --include=*.css | grep -v legacy.css
```

对每条新出现的选择器，去它的 `.tsx` 找到实际渲染场景，确认能归到九类白名单里的哪一类，写一句理由再加进
`attention-allow.json`；**归不进去的不要塞白名单**，那是要改颜色（多半该换 `--notice`）的产品代码问题，
报给控制者。

当前清单与白名单类别的对应（本次生成时逐条核对过；2026-09-28 W2 复核时新增 `.upload-task-state.tone-attention`
（工作台队列行「待审核」状态词），并把失配的 `.basket-destructive-actions button.permanent-delete`
改成实际渲染的 `.question-basket .permanent-delete`——`.basket-destructive-actions` 这个类名在当前代码里
已经不存在，旧条目一直没真正生效）：

| 选择器 | 白名单类别 | 场景 |
|---|---|---|
| `.q-no.is-attention`, `.pip.attention`, `.tag.attention` | 待审 / 冲突题号与文档 | 题号红圈、`PageHeader` 摘要行「N 份待审核」、列表项标签 |
| `.question-box.status-conflict`, `.question-box.status-pending` | 冲突题框 | 原卷对照面板里冲突 / 待处理的题目框 |
| `.model-assessment .needs-review` | 需人工核查 | 审核台模型置信度评估「需要复核」 |
| `.section-subject-review` | 学科待确认 | 分节学科待确认按钮 |
| `.missing-check-toggle`, `.missing-check-item`, `.missing-check-kind`, `.missing-check-count > i` | 漏题检查 | 漏题检查条与其展开列表 |
| `.review-readiness-banner`, `.readiness-row`, `.readiness-action`, `.readiness-plain`, `.readiness-locked-note` | 漏题检查 / 无答案 / 待绑定图片 | 「无法完成审核」就绪提示条（缺页、题号非法、待绑定图片各一行） |
| `.loose-image-box`, `.loose-image-title .eyebrow`, `.loose-rail`, `.loose-rail-item`, `.loose-bind-warning` | 待绑定图片 | 原卷上「未绑定题目」的散图标记与侧栏 |
| `.answer-connector-marker.status-conflict`, `.answer-region-chip > .answer-region-remove` | 冲突题框 / 危险按钮 | 答案连线冲突标记；删除答案区（危险操作）的悬停态 |
| `.diff-panel`, `.diff-row`, `.diff-toggle`, `.diff-value-vision` | 需人工核查 | 模型识别值与人工修正值不一致的对照面板 |
| `.q-no.is-attention.is-selected` 由上一条 `.q-no.is-attention` 覆盖（同一元素追加类名） | 同上 | — |
| `.btn-danger-soft`, `.btn-danger-solid`, `.icon-danger`, `.explorer-commandbar > button.danger`, `.basket-item-actions button.danger`, `.bank-delete-selected`, `.question-basket .permanent-delete`, `.asset-card-actions button.danger`, `.review-more-menu > div > button.danger`, `.material-editor-danger .btn.danger`, `.dialog-icon` | 危险按钮 | 各处删除 / 移出题库等破坏性操作的按钮与删除确认对话框图标 |
| `.field-error`, `.form-error`, `.editor-inline-error`, `.bank-notice.error`, `.answer-import-error`, `.queue-controls > p.error`, `.upload-concurrency > p.error`, `.upload-model-setting > p.error`, `.upload-task-action-error`, `.upload-dropzone-rejected`, `.review-save-state.danger`, `.ui-dialog .error`, `.connection-state.failed` | 错误提示 | 表单校验、保存失败、模型连接测试失败等错误文案 |
| `.sm-attention`, `.ui-seg-count.attention`, `.ui-toast.attention`, `.upload-doc-tab.attention`, `.upload-task-state.tone-attention` | 待审 / 需人工核查（通用组件） | `StatusMark`/`SegmentedControl`/`Toast`/文档页签/队列行状态词的 `tone="attention"`——这些组件只在调用方判定「需要老师处理」时才会传入该 tone，样式本身是复用的视觉令牌。队列行的 `.upload-task-state.tone-attention` 只在 `markForTask`（`apps/teacher/src/features/upload/lib/taskMarks.ts`）判定 `serverStatus === "reviewing"`（待审核）时出现 |

不用 `[role=alert]` 这种不带类名的属性选择器兜底：当前所有用 `role="alert"` 包裹的提示区块（如
`ReviewReadinessBanner`）都已经被上表里具体的类名选择器（`.review-readiness-banner` 等）覆盖到了；留着
`[role=alert]` 只会让将来任何一处新加 `role="alert"` 的元素（哪怕它不该用朱红）都被自动放行，是比逐类名
白名单更容易被滥用的口子，所以不收进 `attention-allow.json`。

### grep 命中但**不在**白名单里的（报给控制者，不在本任务里改）

- `.answer-import-warning`（`AnswerImportDialog.tsx` 「勾选后会覆盖已有的人工修正」、`ReviewPage.tsx`
  「本阶段暂不支持修改」）——是提醒性说明文字，不是待审 / 冲突 / 无答案 / 漏题 / 待绑定图片 / 需人工核查 /
  学科待确认 / 危险按钮 / 错误提示里的任何一类，用朱红偏跳脱决策 46，建议换 `--notice`。
- `.material-editor .edit-field em`（`MaterialEditor.tsx` 「未保存」标记）——是「有未保存改动」的状态提示，
  不是九类白名单之一，同样建议换 `--notice` 或中性色，而不是朱红。

## 判定口径与第一轮之后的修正（2026-09-28，T16 分拣）

第一轮 49 个组合的结果（对比度 1300、重叠 143、裁切 9、动画 2、磨砂 6）绝大多数是审计工具自身的问题，
逐类取证见 `.superpowers/sdd/09c-组件动效与深色模式-实施计划/task-16-triage-report.md`。改动与理由：

1. **页面不可见时不出帧（最大的一类假阳性）。** `--attach` 接管的窗口被挡住时
   `document.visibilityState === "hidden"`，浏览器不出帧：切主题后 CSS 过渡一直停在「待开始」，
   `getComputedStyle` 读到的是切换前的旧值（卡片底色还是浅色主题的白，文字已经是深色主题的浅灰 → 1.23:1）；
   `requestAnimationFrame` 不跑，motion 的进场动画停在第一帧（面板没滑到位 → 重叠；减少动态效果下动画
   一直「running」→ 动画发现）；`backdrop-filter` 的 1ms 过渡也没走完（→ 磨砂发现）。`run.mjs` 的等待
   改为 `settle()`：连续截 1×1 的图逼浏览器出帧，再等到 `__uiAudit.pendingAnimations()` 归零（最多 3s）。
   报告每条多了 `visibility` 与 `pendingAnimations` 两个字段，`pendingAnimations > 0` 的那条结果不可信。
   **不是放宽**：检查本身一条没改，只是保证检查读到的是稳定后的样式。
2. **颜色格式。** `parseColor` 以前只认 `rgb()/rgba()`；Chrome 对 `color-mix()` 返回 `color(srgb …)`
   或 `oklab()/oklch()`，认不出就被当成透明层跳过（审核台节简称因此 1.00:1）。现在支持 rgb / color(srgb |
   srgb-linear | display-p3) / oklab / oklch；**仍认不出的格式记成一条对比度发现「无法解析颜色」**，
   不再静默跳过——比原来更严。
3. **磨砂区的底更严。** 以前遇到不透明祖先底色就只算那一种；现在只要中间隔着 `backdrop-filter` 的层，
   就在祖先底色之外再算 `--bg`、`--surface` 与页面上实际显示的每个光斑（用光斑自己的颜色与不透明度，
   不再写死 0.36）——对应规格 11.1 第 5 条「磨砂区按最不利的底算」。更严。
4. **模态层背后的页面不算重叠（放宽，理由如下）。** 题库编辑面板打开时，遮罩与面板盖住整页，背后卡片上的
   按钮全被记成「被 textarea 盖住」（第一轮 143 条里的 113 条）。模态打开时背后的页面按设计就点不到，这
   不是规格 11.1 第 1 条要抓的「控件互相盖住」。判定：中心点命中的元素在某个模态层
   （`[aria-modal=true]`、`[role=dialog]`、`[role=alertdialog]`、`.ui-scrim`、`.ui-sheet-scrim`）里、而被测
   元素不在这一层里，就跳过；同一层里的控件互相压住、以及没有模态时的一切重叠照旧报。
5. **不可见的元素不参与检查（修正，不是放宽）。** `visible()` 加上 `[inert]` 与 `element.checkVisibility()`：
   关着的 `<details>` 里的内容 Chrome 用 content-visibility 藏起来，`getBoundingClientRect` 却照样给出布局
   尺寸，审核台「更多」菜单里的按钮因此被当成盖在编辑区上。它们在屏幕上根本不存在。
6. **减少透明度的模拟。** `run.mjs` 用 `matchMedia('(prefers-reduced-transparency: reduce)')` 判断
   DevTools 的媒体特性模拟是否生效（本机 Edge 支持）；不生效时改用应用自己的「关闭磨砂」开关
   `html.no-glass`，报告里 `transparencyMode` 注明用的是哪一种。生效时每个状态**另外**再切一次
   `html.no-glass` 单独查一遍磨砂（规格 11.5「不支持 / 减少透明度 / 关闭开关三种情况都退回实底」）——更严。
7. **减少动态效果那一轮的主题。** 以前那一轮没带 `prefers-color-scheme`、也没重设 `data-theme`，实际跑的是
   上一轮留下的深色、报告却当浅色；现在显式切回浅色。
8. 删掉了 `closest("input::placeholder")` 这个永远匹配不到的选择器（伪元素不能用在 `closest` 里）。

## 已知限制

- `document.elementFromPoint` 只查当前视口内可见区域，视口外的重叠查不到（各尺寸各跑一次可以覆盖大部分
  布局）。
- `checkOverlap` 只检查页面上前 400 个可见交互元素（`.slice(0, 400)`），元素特别多的长列表页尾部不在
  检查范围内。
- 对比度按「最不利的底色」估算：半透明背景、以及隔着磨砂层的背景，会在几个可能的底色（`--bg`、`--surface`、
  页面上显示着的光斑与底色的叠加）上各算一次对比度，取最差的一个，可能比人眼实际观感更严格。
- 对比度只看 DOM 祖先的 `background-color`，不看 `background-image`（渐变）与定位在文字下面、却不是祖先的
  元素；原卷（扫描图）上的标签按它自己的底色算。
- `dialogCalls` 只能抓到当前页面上下文里对 `window.alert/confirm/prompt` 的直接调用；如果代码在 iframe
  或独立弹出窗口里调用原生对话框，这里看不到。
- `checkMotion` 依赖 `document.getAnimations()`（规格 11.1 第 7 条的原话），看得到 CSS 动画、CSS 过渡与 motion
  交给 WAAPI 的动画；motion 用 JS 逐帧写样式的动画（弹簧、`layout`/`layoutId` 投影，例如分段控件的指示块）
  **看不到**——2026-09-28 实测在题库编辑面板里切「编辑 / 预览」，正常与减少动态效果下 `getAnimations()` 都是空的。
  这部分靠 `MotionConfig reducedMotion="user"`（`MotionProvider.tsx`）保证，浏览器验收时人工看一眼。
