# jianti-api

**FastAPI 装配层。** 把 adapters 的实现插进 domains 的接口，暴露成 HTTP。

> **当前状态：06（后端骨架与 API 契约）、07（模型网关与计量计费）已执行。** 见
> [`docs/rebuild/06`](../../../docs/rebuild/06-后端骨架与API契约.md)、
> [`docs/rebuild/07`](../../../docs/rebuild/07-模型网关与计量计费.md)。
>
> 08b 增量：`routers/documents.py` 的 `ConfirmPageUploadRequest` 新增可选
> `textLayer`/`imageHypotheses`（写进 `Page` 对应两列），`QueueDocumentRequest` 新增
> 可选 `textParseResult`（直接赋值给已经 attach 在当前事务 session 上的 `Document`
> ORM 对象，不需要单独一条 UPDATE）——三者都省略时是路径 A 不可用的默认状态，管道
> 行为与 08 现状完全一致。改动后跑过 `make contract`，前端类型已重新生成。
>
> 10d（`docs/rebuild/10d`）：审核组合新增 `diagnostics`、逐题 `answerRegions`/`tagSuggestions`/`materialId`/
> `materialOrder`、逐节 `materials`/`subjectNeedsReview`，`QuestionRegionOut.source`、`TagOut.source`、差异条目 `suspicious`；
> 新端点 `acceptQuestionTagSuggestion`/`dismissQuestionTagSuggestion`（`routers/tags.py`）与
> `createDocumentMaterial`/`patchDocumentMaterial`/`deleteDocumentMaterial`（`routers/documents.py`）；
> 改节学科即清掉「学科待确认」。
>
> 10e（`docs/rebuild/10e` §三）：审核组合新增 `looseImages`、`materials[*].assets`、诊断 `pending_image`（`looseImageId`），
> `answerRegions` 改读 `part = answer`（文档还没有管道写的答案区时回退变体载荷）、`regions` 只含题面框，`QuestionRegionOut.part`；
> 新端点 `bindLooseImage`/`ignoreLooseImage`/`unbindLooseImage`（`routers/documents.py`，裁剪复用 `questions.py` 的
> `crop_page_image`/`build_cropped_question_asset`，非 `pending` 等状态冲突 409 `loose_image_status_conflict`）；
> `PUT /questions/{id}/regions` 可选 `part`；`approveDocument` 的 `review_not_ready` 多一个恒在的 `pendingImageIds`。
>
> 10e §8.1（决策 37）：`LooseImageBindRequest` 为 `questionId`/`materialId`/`questionIds` 三选一（`questionIds` 1~50、不重复、
> 同一文档同一节，否则 422）；新端点 `rebindLooseImage`（须 `bound`，否则 409；同一事务里删原图 → 清理变空的材料 →
> 按新落点绑定，落点不变原样返回）。`_plan_bind`/`_bind_to`/`_release_loose_image` 由 bind/rebind/unbind 共用，
> `_create_manual_material`/`_dissolve_material` 与 `createDocumentMaterial`/`deleteDocumentMaterial` 共用。
>
> 10f（`docs/rebuild/10f`）：`createDocument` 在 checksum 复用之后查同名（`_raise_if_same_name`，409 `duplicate_document_name`，
> 不建行；请求体 `allowDuplicateName`）；`queueDocumentExtraction` 在文档还是 `uploading` 时写 `page_fingerprints` 并查同内容
> （`_raise_if_same_content`，409 `duplicate_document_content`；`allowDuplicateContent`）。`QuestionOut` 加 `sources`/`merge`/
> `mergeOptOut`，所有回执经 `_question_out`/`build_question_out`（含手动补题与审核视图的 `provenance_update`）；
> `QuestionReviewOut.mergeTarget`；`approveDocument` 同一事务里 `enter_bank_for_document`，`_apply_question_update` 在状态变化时
> 进出题库，`deleteDocument(with_questions)` 在同一个 SAVEPOINT 里先 `leave_groups_for_document` 再删；新端点
> `optOutQuestionMerge`/`setQuestionMergeMain`；`listQuestions` 只返回卡片（不在组里 + 各组主版本）、加 `documentId`。
>
> 11（`docs/rebuild/11`）：`QuestionOut` 家族搬到新文件 `question_schemas.py`（避免 `bank_schemas.py` 与
> `routers/questions.py` 之间的 import 环，`routers/questions.py` 原样重导出全部名字，其余模块的 import 不用改）；
> 新 `bank_schemas.py`（`BankQuestionOut`/`build_bank_questions`/`VariationReviewOut`，题库卡片与变式回执共用）、
> `variation_schemas.py`（`VariationRunOut` 家族、`build_run_out`）；`routers/bank.py` 落地
> `getBankOverview`（`BankOverviewParams` 固定筛选参数，18 条 SQL）/`updateTeacherProfile`，R24 把这里原来的占位模型
> `QuestionSourceOut` 改名 `BankSourceDocumentOut`（消掉与 10f 来源模型的 OpenAPI 撞名，10f 那个回到短名）；
> 新 `routers/question_folders.py`（建/改/删/移，`QUESTION_APPROVE`）；`routers/questions.py` 补齐
> `listApprovedQuestions`/`moveQuestionsToFolder`/`batchDeleteQuestions`（按整组展开，R19）；新 `routers/variations.py`
> （生成/`by-key` 查询/按 id 查询/采用/放弃，全部 `VARIATION_GENERATE`，`by-key/{key}` 声明在 `{run_id}` 之前）；
> `deps.py::scoped_model`（`MeteredModel` 套短会话 `ScopedQuotaRepository`/`ScopedUsageRepository`，专供
> 会跑几分钟模型调用的端点用，避免 `Depends(model)` 那样让请求 session 在模型调用期间挂着不提交）；
> `files_acl.py` 新增批量的 `sign_document_download_urls`（题库总览一次性签完一页题的全部图，不再逐个查）。
> 11 验收后：`QuestionSourceOut` 加 `origin`（`original`/`generated`）与 `generatedFrom`（`QuestionGeneratedFromOut`：变式父题的
> 文档名 / 节 / 题号，父题已删为 `null`），`sourceRemoved` 不变（合成文档恒为真）。
>
> 12（`docs/rebuild/12`）：新 `paper_schemas.py`（`PaperWriteIn`/`PaperOut`/`PaperSummaryOut`/`PaperPrintDataOut` 等入参/出参
> 模型族，`build_paper_out`/`build_print_data`）；`paper_folder_schemas.py`（`PaperFolderOut`，与 `paper_schemas.py` 并行的
> 独立文件——两个任务并行开发时各自持有自己的 schema 模块，避免同一个文件的写冲突）；`paper_template_schemas.py`
> （`PaperTemplateIn`/`PaperTemplateOut`，同样是并行任务各自持有的独立模块）；`routers/papers.py` 重写：`smartFillPaper`/
> `createPaper`/`getPaper`（已有）/`savePaper`/`updatePaperMeta`/`deletePaper`/`copyPaper`/`getPaperPrintData`（已有，
> 本阶段接真实数据而非契约占位），`POST /papers/smart-fill` 声明在任何 `/papers/{paperId}...` 之前（硬规则：字面量路径
> 先于参数路径）；新 `routers/paper_folders.py`（建/改/删）、`routers/paper_templates.py`（CRUD，重名 409 `duplicate_name`）；
> `bank_schemas.py` 的题图与材料图模型新增可空 `width`/`height`（供前端 R13 图片选项排版按最大高宽比统一尺寸）。

> 14（`docs/rebuild/14` 执行记录）：新路由文件一任务一个——`routers/platform_{tenants,users,billing,health,audit,models_extra,public_bank,tag_catalog,paper_presets}.py`
> （`APIRouter(prefix="/platform", dependencies=[Depends(require_ops)])`，业务池令牌一律 404）、`routers/school_{members,audit,bank,reports,tag_catalog}.py`（`require(Action.*)`，
> 全部 `ctx.tenant_id` 约束）、`roster_import.py`（multipart，需要 `python-multipart`）、`question_visibility.py`（教师共享 / 取消共享）、`paper_presets.py`（租户读预设）；
> schema 在各自的 `*_schemas.py`；`audit.py::audit()` 是写审计的唯一入口，写操作调用它；`deps.py` 新增 `get_casdoor_admin`（缺凭据返回 503 桩）、`ensure_user_active`、
> `ensure_has_usable_tenant`、`health_redis`，`current_tenant` 对停用 / 软删租户抛 `tenant_disabled`。`files_acl.py` 的读路径放宽到 `{本租户, 平台}` 并按可见性谓词逐对象授权。

## 结构

```
src/jianti_api/
├─ main.py       应用装配：中间件 + 错误处理器 + ALL_ROUTERS 循环装配
├─ middleware.py RequestContextMiddleware：request id、access log、500 兜底
├─ deps.py       依赖注入：current_user / current_tenant / require(action) / storage
├─ errors.py     领域异常 → RFC7807 响应映射
├─ pagination.py 统一分页/排序：Page / Pagination / PageParams / parse_sort
├─ files_acl.py  对象 key 的逐对象授权（documents/submissions 两支）
├─ export_openapi.py  `python -m jianti_api.export_openapi [--out PATH]`
└─ routers/      按资源分组，`__init__.py` 里的 ALL_ROUTERS 是唯一注册入口
```

## 这里放什么 / 不放什么

| 放 | 不放 |
|---|---|
| 路由定义与请求响应模型 | **业务逻辑**（属于 domains） |
| 依赖注入与鉴权 | 直接的 SQL 或 HTTP 调用（属于 adapters） |
| 异常到状态码的映射 | 任何 worker 才需要的逻辑 |
| 跨领域的应用服务编排 | |

## 路由分组：12 之后的实际落地状态

```
/healthz          真实（02 落地，06 补齐 response_model/operation_id）
/auth              真实（05）
/platform          真实（05 骨架 + 07 增量 + 14 全部）；挂 require_ops 在 router 级 dependencies；
                   platform.py 只留 model-profile CRUD/test/reprice 与租户配额 upsert/delete，
                   其余按主题拆到 platform_*.py（租户/用户/账单/健康/审计/模型增量/公共题库/标签/预设，14）
/questions         真实（11）：listQuestions/getQuestion/listApprovedQuestions/moveQuestionsToFolder/
                   batchDeleteQuestions，全部按整组展开（R19）
/documents         真实（08~10f）：上传、入队、审核组合、材料、游离图、删除等
/bank              真实（11）：getBankOverview/updateTeacherProfile
/question-folders  真实（11）：建/改/删/移
/variations        真实（11）：生成/`by-key`查询/按 id 查询/采用/放弃
/papers            真实（12）：smartFillPaper/createPaper/getPaper/savePaper/updatePaperMeta/
                   deletePaper/copyPaper/getPaperPrintData
/paper-folders     真实（12）：建/改/删
/paper-templates   真实（12）：CRUD，重名 409 duplicate_name
/paper-library     真实（12）：getPaperLibrary
/tenant            真实：GET /tenant/settings（没有写路径）
/school            真实（14）：members/invitations/classes teachers/questions/contributions/assignments/reports/audit-logs/tag-catalog
/files             真实：createUploadTicket（预签名 POST）/ createDownloadUrl
/models            真实（07）：listModelProfiles/createModelProfile/setDefaultModelProfile/
                   updateModelProfile/deleteModelProfile/testModelProfile，全部
                   require(Action.MODEL_KEY_CONFIGURE)；test 走 Depends(model) 的
                   MeteredModel，不是裸网关——连接测试也要写用量、也要过配额
/usage             真实（07）：listUsageRecords/getUsageSummary/getQuotaStatus，全部
                   require(Action.USAGE_VIEW)；getQuotaStatus 是 ◐ 的显式例外
                   （教师能看租户级 limits/used 聚合，看不到别人的明细）

classes / assignments / submissions / student / practice / comment-templates   真实（13/13c）；名册导入 `POST /classes/{id}/roster/import`（14）
```

## 硬规则

- 每个端点必须写全 `response_model` / `status_code` / **`operation_id`**（决定生成的 TS 函数名，必须稳定，`^[a-z][A-Za-z0-9]*$`）
- 统一分页响应 `{items, pagination}`，`pageSize` 上限 100；**query 依赖模型必须是端点唯一的 query 字段**——FastAPI 只在 `Annotated[Model, Query()]` 是唯一 query 参数时才展开成独立字段，混入裸 query 参数会得到一个要求传整个 JSON 对象的诡异 422
- **字面量路径必须声明在参数路径之前**（`/questions/approved` 要早于 `/questions/{id}`），否则会被参数路由先吃掉，返回一个误导性的 422 而不是命中真正的处理器
- 错误响应是 RFC7807 风格（`type`/`title`/`status`/`code`/`detail`/`instance`/`requestId`/`retryable`/`extra`），业务代码只认 `code`
- 契约占位端点用 `jianti_core.errors.NotImplementedYetError(stage="NN")`，保留真实的 `Depends(require(action))`——鉴权契约从第一天就是活的（14 之后没有剩余占位）
- 新增 `/platform/*` 端点要追加进 `tests/api/test_platform_models.py::_BIZ_BLOCKED_REQUESTS`，并登记进 `tests/api/test_admin_authz_matrix.py` 的 POLICY（新路由缺条目会失败）
- **不要用 DELETE 携带 JSON body**（旧系统有两处，已改为 POST）
- 契约变更后跑 `make contract`（仓库根），`make contract-check` 额外做 `git diff --exit-code`

## 补齐的读端点

旧系统有 7 处数据由 Server Component 直连数据库，没有 HTTP 端点。清单见 `docs/rebuild/06` 第五节，本阶段只落地契约（`response_model` 定义好、出现在 OpenAPI 里），实现随 10/11/12 阶段落地。其中两个是复合端点（`/bank/overview`、`/documents/{id}/review`），能省 5~6 个往返，但要有独立 response model，别退化成万能查询接口。

## 存储层集成

`/files` 端点、`files_acl.py`、`confirmPageUpload` 都依赖 `jianti_adapters.storage`（`MinioStorage`/`InMemoryStorage` 都实现 `jianti_domains.ports.StoragePort`）。客户端**永远不提供对象 key**——服务端从类型化字段（`purpose`/`documentId`/`pageNumber`/`sha256`/…）构造，上传路径因此没有路径穿越面；下载端点的 key 走 query 参数，不走 `{key:path}`。

## 模型网关集成

`deps.py::model()` 组装 `MeteredModel(get_model_gateway(), quota=..., sink=..., ctx=...)`
注入进 `/models/{id}/test` 与未来 08/11/13 的调用点——路由层/领域服务只认识
`jianti_domains.ports.ModelPort`，从不直接拿 `get_model_gateway()` 的裸网关（拿了就
意味着跳过配额检查与用量写入，`test_model_profile` 端点第一版就踩过这个坑）。测试用
`app.dependency_overrides[model] = lambda: ScriptedModel(...)`，与 `storage()` 一致。
