# jianti-api

## 职责

**FastAPI 装配层。** 把 adapters 的实现插进 domains 的接口，暴露成 HTTP：路由与请求/响应模型、依赖注入与鉴权、异常到 RFC7807 响应的映射、
跨领域应用服务的编排。OpenAPI 是与前端的契约（`make contract` 生成 TS 类型），当前 137 个路径 / 162 个操作。

## 目录

```
src/jianti_api/
├─ main.py            应用装配：中间件 + 错误处理器 + ALL_ROUTERS 循环装配
├─ middleware.py      RequestContextMiddleware：request id、access log、500 兜底
├─ deps.py            current_user / current_tenant / require(action) / storage / model / scoped_model / get_session
├─ errors.py          JiantiError → RFC7807 响应映射（也映射框架自己的 HTTP 状态码）
├─ pagination.py      Page / Pagination / PageParams / parse_sort
├─ sse.py             SSE 帧输出
├─ files_acl.py       对象 key 的逐对象授权（documents / submissions 两支）+ 批量 sign_document_download_urls
├─ export_openapi.py  python -m jianti_api.export_openapi [--out PATH]
├─ *_schemas.py       schemas（CamelModel 基类）、question_schemas、bank_schemas、variation_schemas、paper_schemas、
│                     paper_folder_schemas、paper_template_schemas、teaching_schemas、student_schemas、
│                     student_learning_schemas、retry_schemas
└─ routers/           25 个模块，routers/__init__.py 的 ALL_ROUTERS 是唯一注册入口
```

**routers/ 按资源**：`health`（`/healthz`）、`auth`、`platform`（挂 `require_ops`）、`tenant`（仅 `getTenantSettings`）、`files`、`models`、`usage`、
`documents`（创建/列表/审核视图/节与材料/待绑定图片/入队/SSE/确认页/批准/删除）、`answer_imports`（同 `/documents` 前缀）、`queue`（识题队列总览
与控制）、`questions`、`tags`、`bank`、`question_folders`、`variations`、`papers`（含 `/paper-library`）、`paper_folders`、`paper_templates`、
`classes`、`assignments`、`submissions`（批改与复核）、`grading_queue`（`/queue/grading`）、`comment_templates`、`student`（作业作答）、
`student_learning`（错题本/自主练习/交后重练，同 `/student` 前缀，独立模块避免并行分支冲突）。

## 常用命令

```bash
cd backend
uv run uvicorn jianti_api.main:app --reload --port 8000
uv run pytest tests/api -q                       # ASGI + 内存 SQLite / 假 Port，无网络（约 989 条）
uv run python -m jianti_api.export_openapi --out ../frontend/packages/api-client/openapi.json
make contract          # 仓库根：导出 OpenAPI → 前端生成 TS 类型 → tsc --noEmit
make contract-check    # 多一步 git diff --exit-code（契约漂移门）
```

## 边界与约束

| 放 | 不放 |
|---|---|
| 路由定义与请求响应模型 | **业务规则**（属于 domains） |
| 依赖注入与鉴权 | 直接的 SQL 或 HTTP 调用的实现（属于 adapters；简单查询可在路由里用 session，复杂读写走 adapters 仓储） |
| 异常到状态码的映射 | worker 才需要的逻辑 |
| 跨领域的应用服务编排 | |

- 每个端点必须写全 `response_model` / `status_code` / **`operation_id`**（决定生成的 TS 函数名，必须稳定，`^[a-z][A-Za-z0-9]*$`）
- 统一分页响应 `{items, pagination}`，`pageSize` 上限 100；**query 依赖模型必须是端点唯一的 query 字段**——FastAPI 只在 `Annotated[Model, Query()]` 是唯一 query 参数时才展开成独立字段，混入裸 query 参数会得到要求传整个 JSON 对象的诡异 422
- **字面量路径必须声明在参数路径之前**（`/questions/approved` 早于 `/questions/{id}`；`POST /papers/smart-fill` 早于 `/papers/{paperId}...`；`variations/by-key/{key}` 早于 `{run_id}`），否则被参数路由先吃掉
- 错误响应是 RFC7807 风格（`type`/`title`/`status`/`code`/`detail`/`instance`/`requestId`/`retryable`/`extra`），业务代码只认 `code`
- 契约占位端点用 `NotImplementedYetError(stage="NN")` 并保留真实的 `Depends(require(action))`——鉴权契约从第一天就是活的
- **不要用 DELETE 携带 JSON body**（旧系统有两处，已改为 POST）
- 客户端**永远不提供对象 key**——服务端从类型化字段（`purpose`/`documentId`/`pageNumber`/`sha256`/…）构造 key，上传路径没有穿越面；下载端点的 key 走 query 参数，不走 `{key:path}`
- `deps.py::model()` 组装 `MeteredModel`；路由层/领域服务只认 `ModelPort`，**不直接拿裸网关**（跳过配额检查与用量写入）。会跑几分钟模型调用的端点用
  `scoped_model`（短会话计量），避免请求 session 在模型调用期间 idle-in-transaction。测试用 `app.dependency_overrides[model] = lambda: ScriptedModel(...)`，与 `storage()` 一致
- 跨租户访问返回 404；学生端点的数据隔离由 `jianti_adapters.teaching.students.require_current_student` + 仓储层每条查询带 `student_id` 双重保证
- `POST /auth/logout` 收可选 `idTokenHint`，有才返回带 `id_token_hint` + `state` 的 Casdoor 登出地址，否则 `null`
- 出入参 camelCase（`CamelModel`）；`QuestionOut` 家族在 `question_schemas.py`，`routers/questions.py` 原样重导出，避免与 `bank_schemas.py` import 环

## 当前落地范围

02～13c 涉及的 HTTP 面全部真实。仅存的占位：`/platform` 下的 `repricePlatformModelProfileUsage`、`getPlatformUsageSummary`（stage 14）；
`/tenant` 只有读端点，写路径留给 14。各路由组要点：

- 识题与审核（08、10 系列）：入队 409 `duplicate_document_name`/`duplicate_document_content`（`allowDuplicateName`/`allowDuplicateContent` 放行）；
  审核组合含 `diagnostics`、`looseImages`、`materials`、`answerRegions`、`tagSuggestions`、`mergeTarget`；`approveDocument` 的
  `review_not_ready` 恒带 `pendingImageIds`；待绑定图片 `bind`（`questionId`/`materialId`/`questionIds` 三选一）/`rebind`/`ignore`/`unbind`
- 题库与变式（11）：`getBankOverview` 固定 18 条 SQL；变式生成/`by-key` 查询/采用/放弃；批量移动删除按整组展开
- 组卷（12）：`smartFillPaper`/`createPaper`/`savePaper`/`updatePaperMeta`/`deletePaper`/`copyPaper`/`getPaperPrintData`，卷库文件夹与模板
- 作业闭环（13、13c）：班级与学生、作业布置/预览/关闭/重开/作业码/报表/公布答案、学生作答/交卷/结果、教师批改与 AI 批改复核（采用/拒绝）、
  评语模板、错题本、自主练习、交后重练（教师 `retry-settings` 与三个只读视图，学生 `retries`）；批改队列 `/queue/grading`

## 相关文档

`docs/rebuild/06`（契约、错误模型、路由分组表）、`07`、`08`、`10`~`10f`、`11`、`12`、`13`；`docs/plan/13c`。前端如何消费这些契约见 `frontend/CLAUDE.md`。
