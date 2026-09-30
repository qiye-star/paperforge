# @jianti/student

学生端。**全新功能**，旧系统（tag `legacy-nextjs-final`）没有对应实现。先做电脑 Web 端（决策 4），移动端与小程序留后。

## 职责

作业列表与加入（作业码）、在线结构化作答 + 拍照上传、成绩与批改结果、错题本、自主练习、作业交后重练。

## 目录

```
src/
├─ main.tsx · App.tsx      路由（basename "/student"，页面按路由懒加载）
├─ ShellLayout.tsx         AppShell（teacherContext={false}）；导航：作业 / 成绩 / 错题本 / 自主练习
├─ roleGate.tsx            非学生身份登进来时说明原因
├─ stage.tsx               学段刻度（小学/初中/高中），配合 styles/student.css 的 --st-* 变量
├─ auth/CallbackPage.tsx   /student/auth/callback
├─ styles/student.css
└─ features/
   ├─ assignments/  作业首页（/）+ JoinByCode 作业码加入
   ├─ answering/    作答专注页（/assignments/:submissionId，壳外，自带 <RequireAuth>）
   ├─ results/      成绩列表（/results）+ 单次结果（/assignments/:submissionId/result）
   ├─ retry/        作业交后重练记录页（/assignments/:submissionId/retries，13c）
   ├─ mistakes/     错题本（/mistakes）
   └─ practice/     自主练习（/practice、/practice/:sessionId）
```

## 常用命令

```bash
pnpm --filter @jianti/student dev         # http://localhost:5174/student/
pnpm --filter @jianti/student typecheck
pnpm --filter @jianti/student test
pnpm --filter @jianti/student build
```

## 边界与约束

**视觉**：照设计画布「卷匠 · 学生端」（<https://claude.ai/artifact/Ay6ELoFe8dvrnxSimb3hPx>）。天青模块色、主按钮
`.btn-act`（令牌 `--act-fill*`）、选中即「圈」（`BRAND_LOOP_PATH`）、结果色 对 = 绿 / 部分 = 天青 / 没对 = 琥珀。
**学生端不用朱红**（它只属于教师端「需要老师处理」）。

**三条必须守住的业务边界**（服务端强制，前端只是呈现）：
1. 成绩只有到 `published` 才可见；教师复核期间显示「批改中」。
2. 学生看不到其他学生的答卷。
3. 自主练习只能取平台公共题库与本校校本库。

**作答（`answering/`）**
- 四种题型：单选 / 多选（自动判分）、填空（自动尝试，匹配不上转人工，不判错）、解答（AI 批改，教师复核）。
- 草稿自动保存走 `@jianti/domain` 的 `AutosaveScheduler`（`answerDraft.ts` 的 `diffDrafts`）；**`flush()` 在最终保存失败时 reject，
  交卷前必须 `try/catch`**。断网/关页面不丢。
- 公式输入是「符号面板 + LaTeX」，`MathText` 实时预览；写不出来可直接拍照。
- 拍照压缩在 `compressImage.ts`（长边 ≤ 2000px、JPEG 0.85，单张 10MB、每题最多 3 张），再走预签名直传；
  已知问题（透明 PNG 背景变黑、缺 10MB 二次预检）见 `docs/rebuild/13` 文末。
- 上传相关网络错误统一是 `ApiError("upload_failed")`（带 `extra.step`/`uploaded`/`key`），重试只重做未完成的一步。

**重练（13c）**：作业行在批改中 / 已出分且老师开着重练时有「重练」入口；练习会话页复用（模式名「作业重练」、返回重练记录、
解答题多行输入）。重练**不进**「成绩」页与自主练习历史。

**错题本**：笔记本式整齐条目为主体，侧栏放掌握进度与筛选，可按最近 / 次数排序。

## 当前落地范围

阶段 13（Phase B）+ 作业码加入 + 13c 重练均已落地，全部路由都是真实页面，无 `PlaceholderPage`。

## 相关文档

`docs/rebuild/13-学生端-作业闭环.md`（含文末执行记录）、`docs/plan/13c-作业交后重练-实施计划.md`。
