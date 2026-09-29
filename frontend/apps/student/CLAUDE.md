# @jianti/student

学生端。**全新功能**，旧系统没有对应实现。

> 当前状态（2026-09-29，`docs/rebuild/13` Phase B）：业务页面已落地——`/` 作业首页、`/results` 成绩列表、
> `/assignments/:submissionId`（壳外作答专注页，自带 `<RequireAuth>`）、`/assignments/:submissionId/result`、`/mistakes`、
> `/practice`、`/practice/:sessionId`。视觉照设计画布「卷匠 · 学生端」（<https://claude.ai/artifact/Ay6ELoFe8dvrnxSimb3hPx>）：
> 天青模块色、主按钮 `.btn-act`（令牌 `--act-fill*`）、选中即「圈」（`BRAND_LOOP_PATH`）、结果色 对 = 绿 / 部分 = 天青 / 没对 = 琥珀，
> **学生端不用朱红**（它只属于教师端「需要老师处理」）。学段刻度见 `src/stage.tsx` + `styles/student.css`（`--st-*` 变量）；
> 非学生身份登进来时 `src/roleGate.tsx` 说明原因。先做**电脑 Web 端**（决策 4），移动端与小程序留后。

> **13c（2026-09-29，`docs/plan/13c`）**：作业交后重练。`features/retry/`（`/assignments/:submissionId/retries` 重练记录页：设置说明、
> 开始 / 继续、锁定原因、历次记录）；作业行在批改中 / 已出分且老师开着重练时有「重练」入口；练习会话页复用（模式名「作业重练」、
> 返回重练记录、解答题多行输入）。重练不进「成绩」页与自主练习历史。

## 功能区

```
src/features/
├─ assignments/   作业列表、截止时间、状态
├─ answering/     在线结构化作答 + 拍照上传
├─ results/       批改结果、正确答案、解析
├─ mistakes/      错题本
└─ practice/      自主练习
```

## 作答的四种题型

| 题型 | 控件 | 判分 |
|---|---|---|
| 单选 | 单选按钮组 | 自动 |
| 多选 | 复选框组 | 自动（集合完全相等） |
| 填空 | 文本框 + 公式输入 | 自动尝试，**匹配不上转人工，不判错** |
| 解答 | 富文本 + 公式 + 附图 | AI 批改，教师复核 |

公式输入先做「符号面板 + LaTeX」方案，用 `@jianti/ui` 的 `MathText` 实时预览。写不出来的学生可以直接拍照。

## 三条必须守住的边界

1. **成绩只有到 `published` 状态才可见。** 教师复核期间显示「批改中」。
2. **学生看不到其他学生的答卷。** 所有查询带 `student_id` 约束，要有越权测试。
3. **自主练习只能取平台公共题库与本校校本库**，取不到某位教师的私人题库。

## 草稿自动保存

作答过程每 10 秒或每次失焦保存，状态保持 `in_progress`。断网或关页面不丢。

## 拍照上传

前端压缩（长边不超过 2000px，JPEG 0.85）后走预签名 URL 直传 MinIO。单张 10MB，每题最多 3 张。前端压缩能显著降低上传失败率，不要省。
