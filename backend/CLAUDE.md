# backend/

Python 后端，uv workspace，5 个可独立安装的包。

> **当前状态：02（仓库骨架）、04（数据模型与迁移）、05（认证与多租户）、
> 06（后端骨架与 API 契约）、07（模型网关与计量计费）已执行。**
> `jianti_core`/`jianti_domains`/`jianti_adapters.db`（40 张表 + 3 个 Alembic 迁移 +
> 触发器与视图）均已落地；05 新增 `jianti_adapters/auth/`（Casdoor JWT 校验、JWKS 缓存、
> OIDC token 交换/刷新、用户镜像同步）、`jianti_domains/identity/policy.py`（32 个
> Action 覆盖 `docs/rebuild/01` 权限矩阵全部 128 格；14 阶段 A6 由 27 增至 32）、`jianti_api/{deps,errors,
> routers/auth, routers/platform}`、`jianti-admin seed-demo`。
>
> 06 新增：RFC7807 错误信封（`jianti_api/errors.py` + `jianti_core/errors.py` 约 30 个
> 类，覆盖旧系统 14 条错误码对照表全部）、`RequestContextMiddleware`（request id/access
> log/500 兜底）、统一分页 `{items,pagination}`（`jianti_api/pagination.py`）、
> 3 个真实端点 + 契约占位（`jianti_core.errors.NotImplementedYetError`；随后各阶段陆续实现，
> 14 阶段已全部落地，现在没有剩余占位；
> 以后新增契约先行端点仍用它，`grep -rn NotImplementedYetError` 是完整 TODO 清单）、`make contract`/`contract-check`
> 契约管线、存储层全部（`jianti_domains/storage_keys.py` 的 key 语法与穿越防护、
> `jianti_domains/ports.py::StoragePort`、`jianti_adapters/storage/`
> 的 `MinioStorage`/`InMemoryStorage`/图片校验、`/files` 预签名端点、对象回收
> `jianti-admin gc-objects`）。执行记录见 `docs/rebuild/06` 文末。
>
> 07 新增：`jianti_domains/model_calls.py`（三协议枚举 + 值对象，`ports.ModelPort`
> 补全）+ `jianti_domains/billing/`（协议构建、SSE 解帧、用量归一化、成本计算、
> Asia/Shanghai 计费周期、配额规则、重试/降级判定、base_url 校验、细粒度授权，全部
> 零 IO）+ `jianti_adapters/models/`（`HttpModelGateway` 真实网关：空闲超时、400
> 三级降级阶梯、假流式回退；`MeteredModel` 计量装饰器；AES-GCM 密钥加密；SSRF 防护；
> `ScriptedModel` 假实现）+ `jianti_api/routers/{models,usage}.py`（六个租户域端点 +
> 三个用量端点）+ `/platform/*` 增量（model-profile CRUD、租户配额 upsert，重算/
> 跨租户用量汇总已在 14 阶段落地）+ `jianti-admin reprice`（历史用量重算 CLI，`docs/rebuild/07`
> §4.4/§7）。执行记录见 `docs/rebuild/07` 文末。
>
> 08 新增：识题服务层（`jianti_domains/ingestion/`：schema/prompts/stream_parser/
> normalize/numbering/review/retry/ports/service，纯逻辑，零 IO）+ 顶层
> `jianti_domains/enums.py`（14 个共享枚举，从 `jianti_adapters.db.enums` 移出）+
> 队列适配器（`jianti_adapters/queue/`：lease/maintenance/circuit/events/progress/
> pool，实现 `TaskQueuePort`）+ 识题仓储与裁剪（`jianti_adapters/ingestion/`：
> `SqlExtractionRepository` 实现 `ExtractionRepositoryPort`、`PillowCropper` 实现
> `ImageCropPort`）+ arq worker 进程（`jianti_worker/`：`settings.WorkerSettings`、
> `lifecycle`、`heartbeat`、`tasks.dispatch`/`tasks.extraction`）+ API 层的识题队列
> 端点（`jianti_api/routers/{documents,queue}.py`：入队、SSE 进度流、轮询兜底、
> 队列总览/暂停/恢复）+ `deploy/api.Dockerfile` 拆分 `api`/`worker` 两个 target、
> `deploy/docker-compose.yml` 新增 `worker` 服务。本阶段恒为 `vision_single`
> 单路视觉识别，08b（双路解析与交叉校验）尚未开始。执行记录见
> `docs/rebuild/08` 文末。
>
> 08b 新增：`jianti_domains/ingestion/{doc_kind,degrade,crossvalidate,
> parse_result_json}.py`（文档类型判定、降级判定、7 字段交叉校验 + 图片四维裁决、
> `ParsedQuestion`/`ParseResult` 的 JSON 序列化/反序列化，全部纯逻辑零 IO）+ `schema.
> ParsedQuestion` 新增 `answer_source`，`ParseResult.content_kind` 改为可选（这是一个
> 跨路径判定，不该由单条路径的 dataclass 强制填出一个自己判断不了的值）+
> `service.py` 接线：`assemble_extraction_request()` 从 `ctx.pages`/`ctx.
> text_parse_result` 派生 `text_layers`/`image_hypotheses`/`content_kind`/
> `text_questions_by_key`（并对 `text_parse_result` 做一次服务端降级复核，不信任
> 前端已经做过的判断）；`_handle_question()` 用 `crossvalidate.compare_question()`
> 替换掉两处硬编码的 `VISION_SINGLE`；新增 `_ingest_text_only_questions()`（挂在
> `done` 事件上，路径 A 找到但视觉从未发出 `question` 事件的题目，落库进独立的
> `ExtractionState.text_only_completed`，不并入 `completed`——那会打乱视觉自报
> `questionCount` 的自洽性校验）+ `QuestionDraft.vision_variant_payload`/
> `text_variant_payload`/`field_diff`/`answer_source` 四个新字段，`persist_question()`
> 按 payload 是否存在决定要不要写对应的 `question_extraction_variants` 行 + 新迁移
> `0006`（`pages.image_hypotheses`、`documents.text_parse_result`，均可空——为空即
> 08b 的「回退方案」字面实现）+ `jianti_api/routers/documents.py` 的
> `ConfirmPageUploadRequest`/`QueueDocumentRequest` 各新增可选字段承接路径 A 的产出。
> 执行记录见 `docs/rebuild/08b` 文末。
>
> 10d 新增（审核台细化与识题精度，决策 25~30，`docs/rebuild/10d`）：迁移 `0008`~`0010`（`question_regions.source`、
> `question_tags.source` + `question_tag_suggestions` + `document_sections.subject_needs_review` + 用途 `tagging`、
> `question_materials` + `questions.material_id`/`material_order`）；识题管道按路径 A 的 `spans` 落 `auto_text` 框
> （扫描件按 `regionHints` 落 `auto_vision`），`done` 之后落共用材料；空纠正判 `both_agree`、差异带 `suspicious`；
> 识题流跑完、终态对账之前跑一次纯文本分类调用（`ingestion/classification.py` + `SqlClassificationRepository`，
> 开关 `EXTRACTION_CLASSIFICATION_ENABLED`）；顶层 `jianti_domains/taxonomy.py`（与前端 `education-taxonomy.ts`
> 由 `test_taxonomy_parity.py` 钉死一致）；`jianti-admin seed-tag-catalog`；`scripts/score_against_gold.py`
> 对照 `docs/pdf_test/gold/` 按字段打分。
>
> 10e 后端（题图归属与答案区，决策 31~36，`docs/rebuild/10e` §二/§三）：迁移 `0011`（`document_images` 待绑定图片、
> `material_assets` 材料的图、`question_regions.part` + 唯一约束 `(question_id, page_number, part)`）；识题管道在 `done`
> 之后落待绑定图片（`ingestion/loose_images.py`，已绑定 / 已忽略的按 `(页码, image_key)` 保留）、按 part 落题面框与答案区
> （`ingestion/regions.py`，某 part 有 `manual` 就整段不动）、`roleHint = answer` → 答案图；入库门槛第六档 `pending_images`
> （`review_not_ready.extra.pendingImageIds` 恒在）；审核组合 `looseImages`/`answerRegions` 读库/`materials[*].assets`/
> `pending_image` 诊断；端点 `bindLooseImage`/`ignoreLooseImage`/`unbindLooseImage`，`PUT /questions/{id}/regions` 加 `part`。
> 10e §8.1（一图多题，决策 37）：`bind` 收 `questionIds`（1 题 = 题图；≥ 2 题 = 共用材料的图——都在同一则材料里就挂过去，
> 否则新建人工材料，移空的空壳材料删掉；规则在 `ingestion/loose_images.plan_bind_target`）；新端点 `rebindLooseImage`
> （原子改绑，落点不变原样返回）；`unbind`/`rebind` 拆掉只剩空壳（正文空、无框、无图）的材料。
>
> 10f（导入查重与题目合并，决策 40~43，`docs/rebuild/10f`）：迁移 `0012`~`0014`（`documents.name_key`、
> `documents.page_fingerprints`、`question_merge_groups` + `questions.fingerprint`/`merge_opt_out`/`merge_group_id`）；
> `POST /documents` 同名 409 `duplicate_document_name`（不建行，`allowDuplicateName` 放行）、第一次入队按逐页文字指纹
> 409 `duplicate_document_content`（`allowDuplicateContent` 放行）；同一道题随多份文档入库、题库里只显示主版本一张卡
> （规则在 `jianti_domains/bank/question_groups.py`，读写在 `jianti_adapters/bank/question_groups.py`：入库 / 单题通过时进入题库、
> 改回待复核 / 拆开 / 删文档前离组）；`QuestionOut.sources`/`merge`/`mergeOptOut`、审核视图 `mergeTarget`、
> 端点 `optOutQuestionMerge`/`setQuestionMergeMain`、`listQuestions` 只返回卡片 + `documentId` 筛选；`normalize_text` 移到顶层
> `jianti_domains/text_compare.py`（`crossvalidate` 重新导出）。
>
> 11（教师端·题库与变式，`docs/rebuild/11`，执行记录见该文档文末）：迁移 `0015`（`variation_runs.diagram_mode`/`created_by`）；
> 六个新错误类（R7，`jianti_core/errors.py`）；`jianti_domains` 顶层 `enums.py` 补 `VariationDiagramMode`/`VariationDifficulty`、
> `taxonomy.py` 补地区/年级表/教材版本/情境标签；`jianti_domains/bank/` 新增 `provenance.py`/`variation_hash.py`（内容哈希，
> 黄金测试对齐旧 JS 逐字节，R3）/`text_rules.py`/`diagrams.py`（题图 DSL 与 SVG，R11/R12）/`variation_rules.py`/
> `variation_prompts.py`/`variations.py`（两阶段工作流编排）/`folders.py`/`search.py`/`profile.py`/`access.py`；
> `jianti_adapters/bank/` 新增 `diagram_raster.py`（`resvg-py` 栅格化，D2）、`folder_repository.py`、`search_repository.py`
> （`/bank/overview` 全部聚合查询，固定 18 条 SQL）、`snapshots.py`、`tags.py`、`bulk.py`（批量移动/删除按整组展开）、
> `variation_service.py`（生成/采用/放弃编排）；10f 的 `question_groups.py` 补三个公开卡片谓词与 `enter_bank` 变式守卫
> （R21：变式题与合成文档永不进合并组）；新依赖 `resvg-py`，`deploy/api.Dockerfile` runtime 层装 `fonts-wqy-microhei`；
> `jianti_api` 新增 `question_schemas.py`/`bank_schemas.py`/`variation_schemas.py`，端点 `getBankOverview`/`updateTeacherProfile`、
> 文件夹 CRUD、`listApprovedQuestions`/`moveQuestionsToFolder`/`batchDeleteQuestions`、变式生成/查询/采用/放弃五个端点，
> `deps.py::scoped_model`（短会话计量，避免模型调用期间请求 session idle-in-transaction）。前端 `/bank` 落地见
> `frontend/apps/teacher/CLAUDE.md`。
>
> 12（教师端·组卷与打印，`docs/rebuild/12`，执行记录见该文档文末）：迁移 `0016`（`paper_items.section_id` + 唯一约束
> `uq_paper_items_paper_id_position`）；两个新错误类（R10）——`paper_assigned` 409、`paper_question_unavailable` 422；
> 文件夹树规则从 `bank/folders.py` 提到顶层 `jianti_domains/folder_tree.py`（R11，`bank/folders.py` 回导出，测试不变）；
> `jianti_domains/papers/`（presets/settings/items/smart_fill/print_view，五个纯逻辑模块，R1/R2/R4/R7/R12/R16）；
> `jianti_adapters/papers/`（repository/folder_repository/template_repository/smart_fill_repository/print_repository）；
> `jianti_api` 新增 `paper_schemas.py`/`paper_folder_schemas.py`/`paper_template_schemas.py`，`routers/papers.py` 重写
> （`smartFillPaper`/`createPaper`/`savePaper`/`updatePaperMeta`/`deletePaper`/`copyPaper`/`getPaperPrintData`）、
> 新 `routers/{paper_folders,paper_templates}.py`。`storage_keys.PRINT_PRESIGN_TTL_SECONDS = 600`（打印题图预签名，
> 其余端点仍是 300 秒）。前端组卷/试卷库/打印落地见 `frontend/apps/teacher/CLAUDE.md`。
>
> 13 Phase A（学生端·作业闭环，`docs/rebuild/13`，执行记录见该文档文末；Phase B 等 09c 合入 `main` 后再做前端页面）：
> 迁移 `0017`（`down_revision = "0016"`）；五个新错误类——`assignment_closed`/`assignment_past_due`/`student_account_linked`
> 409、`student_not_linked` 404、`GradingOutputInvalidError`（可重试）；两个共享件上提为顶层（R4）：`jianti_domains/
> task_retry.py`（原 `ingestion/retry.py`，回导出）、`jianti_domains/json_output.py`（原 `bank/variation_rules.py` 的
> `strip_fence`/`parse_json_object`/`bounded_text`，回导出）；新子包 `jianti_domains/teaching/`（零 IO）：`scoring.py`/
> `submission_state.py`/`mistakes.py`/`analytics.py`/`codes.py`/`access.py`/`grading_prompts.py`/`grading_rules.py`/
> `grading.py`（判分、7 态状态机、错题入本、报表、作业码、权限判断、批改提示词与输出校验、单题批改编排）；
> `jianti_adapters/teaching/`（students/snapshots/mistakes_repository/grading_repository/submission_service/
> classes_repository/practice_repository/review_repository）；批改队列**另起一套**表专属 SQL（R5/R6），不改 08 的
> 识题队列模块——新 `jianti_adapters/queue/grading_lease.py`/`grading_maintenance.py`，`circuit.py` 抽出
> `CircuitColumns` 参数、`pool.py` 抽出通用 `enqueue_signal`；独立 arq 队列 `jianti:grade` 与独立 worker 服务
> `grading-worker`（`jianti_worker/grading_settings.py::GradingWorkerSettings`，`tasks/grading.py::grade_submission`，
> compose 里同镜像 target、独立 `command`/`healthcheck`）；`jianti_api` 新增 `teaching_schemas.py`/
> `student_schemas.py`/`student_learning_schemas.py`（R36：错题本/练习端点落独立模块 `routers/student_learning.py`，
> 不追加进 `routers/student.py`，避免与 T5 的并行分支二次冲突）、`routers/{classes,assignments,submissions,grading,
> student,student_learning}.py`。**并行测试库注意事项**：宿主 `jianti_test`/`jianti_test_ddl` 已升级到 `0017`，仍在
> `0016` 的并行分支需要先 `uv run alembic downgrade 0016` 才能跑集成测试（R37，13 合入 `main` 后失效）。
> 前端纯逻辑与查询层（无界面）落地见 `frontend/CLAUDE.md`。
> 13 追加需求「评语模板」：迁移 `0018`（`comment_templates`，唯一 `(owner_id, kind, text)`，owner CASCADE）；
> `jianti_domains/teaching/comment_templates.py`（规范化、每类 50 条、内置预设）、`jianti_adapters/teaching/
> comment_templates_repository.py`、`routers/comment_templates.py`（四个端点，`SUBMISSION_GRADE`，只能动自己的）。
> 13 真实栈验收修复：`verify_token` 加 `CLOCK_SKEW_LEEWAY_SECONDS = 60`，失败原因以 WARNING 记到 `jianti.auth`（不记 token）；
> `POST /auth/logout` 收可选 `idTokenHint`，有才返回带 `id_token_hint` + `state=LOGOUT_STATE` 的 Casdoor 登出地址（回跳到该端回调页），
> 没有返回 `null`；`select_profile`/`resolve_profile` 新增 `personal_fallback_owner_id`（全校默认 → 本人个人配置 → 平台池，批改 worker
> 传布置老师）；`set_score` 分数未变且原来源 auto / ai 时保留 `graded_by`。

> **13c（2026-09-29，`docs/plan/13c`）**：作业交后重练。迁移 `0020`；`jianti_domains/teaching/retry.py`；
> `jianti_adapters/teaching/retry_repository.py`；`jianti_api/retry_schemas.py`；重练会话是 `practice_sessions`
> （`mode = assignment_retry` + `assignment_id`），判题 / 错题 / 两轮自判复用自主练习；解锁 = 老师开着 ∧ 已交卷 ∧ 答案已公布
> （按策略读时计算）；教师端三个只读视图不受公布策略限制。

> **14（2026-09-30，`docs/rebuild/14` 文末执行记录；计划 `docs/plan/14-B端-运营与学校管理-实施计划.md`）**：B 端运营与学校管理，后端为主。
> - 迁移 `0021`（`tenants.deleted_at`、新表 `invitations`/`audit_logs`/`paper_preset_versions`、`model_profiles.is_default`、
>   `tag_catalog.parent_id/sort_order/retired_at`、`questions.adopted_from_id`；新表均 `tenant_id NOT NULL` + RESTRICT）。
> - `Action` 27 → 32（`QUESTION_MODERATE_SCHOOL`/`SCHOOL_REPORT_VIEW`/`TAG_CATALOG_MANAGE`/`PRESET_MANAGE`/`PLATFORM_USER_MANAGE`），矩阵仍 128 格。
> - 新错误类（`jianti_core/errors.py` 末尾，`test_error_catalog` 有表）：`account_disabled`/`tenant_disabled` 403；`casdoor_admin_unavailable` 503、
>   `casdoor_admin_failed` 502；`invitation_*` 四个；`cannot_disable_self`、`tenant_name_mismatch`/`tenant_deleted`/`tenant_not_deleted`/
>   `tenant_restore_window_passed`、`last_school_admin`、`class_teachers_invalid`、`roster_invalid`、`question_not_in_bank`、`tag_in_use`/`tag_name_taken`/
>   `tag_parent_invalid`、`adopt_asset_missing`、`preset_version_not_draft`/`preset_version_not_published`/`preset_last_published`、`model_profile_disabled`。
> - 新模块：`jianti_domains/audit.py`（`AuditAction`、`scrub_detail`）、`identity/{ports.py::CasdoorAdminPort,invitations.py}`、`bank/public_bank.py`、
>   `papers/{preset_definition.py,preset_v1.json}`、`teaching/{roster_csv.py,school_reports.py}`；`jianti_adapters/{audit/,identity/invitations.py,
>   auth/casdoor_admin.py,platform/,school/,bank/{visibility,public_bank,school_bank}.py,papers/preset_repository.py,teaching/{roster_import,school_report_repository}.py,
>   admin/{purge_tenants,seed_paper_presets,health,tag_catalog}.py}`；`jianti_api/audit.py::audit()` + 一任务一个的 `routers/{platform_*,school_*,roster_import,
>   question_visibility,paper_presets}.py`（`/platform/*` 挂 `require_ops`，`/school/*` 走 `require(Action.*)`），schema 各在 `jianti_api/*_schemas.py`。
>   **不再有契约占位端点**（`NotImplementedYetError` 类保留供以后契约先行用）。
> - **可见性谓词是单点**：`jianti_adapters/bank/visibility.py::question_visible_condition(tenant_id, user_id)` = 自己创建 ∪ 同租户 `school` ∪ 平台 `public`；
>   题库 / 组卷 / 打印 / 作业快照 / 练习池 / `files_acl` / `bucket_for` / 按题 id 的端点都走它，新增读取题目的查询不要自己写租户谓词。已进卷 / 作业的题只看
>   `tenant ∈ {本租户, 平台}`（R5，下架不影响旧卷）。
> - 公共题 = 采纳时复制到平台租户（`bank/public_bank.py::adopt_question`，`adopted_from_id` 反查与幂等）；租户侧按 `question_id` 引用；没有删除端点。
> - 停用强制：`membership.list_for_user` 过滤 `tenants.status/deleted_at`，`current_user` 查 `users.status`，worker 入口 `platform/tenant_guard.py` 短路。
> - Casdoor 管理 API：`Settings.casdoor_mgmt_client_id/secret`（`CASDOOR_MGMT_CLIENT_ID/SECRET`，可空；`deps.get_casdoor_admin()` 缺凭据返回 503 桩，测试用
>   `FakeCasdoorAdmin` + `dependency_overrides`）；`jianti_core.logging` 对 `httpx`/`httpcore` 与 JSON 日志脱敏 `clientSecret=…`。
> - 新依赖 `python-multipart`（名册导入）；新 CLI `jianti-admin purge-tenants`（默认演练）、`jianti-admin seed-paper-presets`。
> - `/healthz` 只返回 `{"status":"ok"}`；`GET /platform/health` 聚合 DB/Redis/MinIO/队列/磁盘/模型。
> - 测试：`tests/api/test_admin_authz_matrix.py` 从 `ALL_ROUTERS` 遍历全部新增端点 × 各角色（新路由缺 POLICY 条目会失败）；新增 `/platform/*` 端点仍要追加进
>   `test_platform_models.py::_BIZ_BLOCKED_REQUESTS`。宿主 `jianti_test` 已升到 `0022`，停在旧 head 的并行分支需先 `alembic downgrade 0021`。
> - 终审修复（Z3）：原卷归上传者所有——`jianti_api/document_access.py::owned_document_conditions` 是文档端点 / 答案卷来源 /
>   `files_acl` 写分支的唯一归属谓词（教师只碰自己上传的，别人的 404）；迁移 `0022` 把去重唯一索引收窄到
>   `tenant_id + created_by + checksum`。题目写路径只给有效创建者（`created_by_condition`），校管读文档对象只放行本校 `school`
>   或已被引用的题图；邀请接受只认 `casdoor_id`；派发查询排除停用 / 软删租户。
> - 已知问题与未验证项（Casdoor 管理 API 语义、真实栈验收）见 `docs/rebuild/14` 执行记录。

## 依赖方向（由工具强制，不靠自觉）

```
jianti-api / jianti-worker     装配层：把实现插进接口
        ↓
jianti-adapters                实现 Port：DB / 存储 / 模型 / 队列 / 认证
        ↓
jianti-domains                 业务规则 + 定义 Port（Protocol）
        ↓
jianti-core                    配置、错误、基础类型（无依赖）
```

**六个领域之间也不许互相 import**（`bank` 不能 import `teaching`）——这条契约
现在同时管两处：`jianti_domains.*` 六个子包，以及 `jianti_adapters.db.models.*`
六个同名子模块（SQLAlchemy 模型按领域拆分，见 `docs/rebuild/04`）。跨领域协作
由 `jianti-api` 或 `jianti-worker` 的应用服务编排。

违反时 `uv run lint-imports` 会失败，该命令必须进 CI 并阻断合并。

**Windows 开发机注意**：`uv run lint-imports` 写缓存文件时会撞上
`configparser`/`open()` 的 Windows ANSI 编码默认值（跟 PYTHONUTF8 无关的另一个
坑，本仓库中文注释很多，踩中概率高）。命令前加 `PYTHONUTF8=1`：

```bash
PYTHONUTF8=1 uv run lint-imports
```

## 常用命令

```bash
uv sync --all-packages                       # 安装
PYTHONUTF8=1 uv run lint-imports             # 依赖方向契约（4 条，见 backend/setup.cfg）
uv run ruff check . && uv run mypy .         # 风格与类型
uv run pytest -q                             # 全部测试（integration 需要下面的 DSN，否则自动跳过）
uv run pytest -m "not integration" -q        # 只跑断网可用的部分
uv run alembic upgrade head                  # 迁移，读 jianti_core.config.settings.database_url
uv run jianti-admin repair --list            # 运维修复命令（docs/rebuild/04 §4.6）
uv run jianti-admin gc-objects --dry-run     # 对象回收，mark-sweep（docs/rebuild/06 §4.6）
uv run jianti-admin reprice --profile-id <id> --dry-run   # 历史用量重算（docs/rebuild/07 §4.4）
uv run jianti-admin backfill-creator --tenant-id <id> --user-id <id>   # 补记漏掉的上传者（docs/rebuild/10c 执行后修复）
uv run jianti-admin backfill-fingerprints --tenant-id <id>             # 补逐页文字指纹（docs/rebuild/10f §三，默认 dry-run）
uv run jianti-admin backfill-merge --tenant-id <id>                    # 补题目指纹、建合并组（docs/rebuild/10f §四，默认演练）
uv run jianti-admin backfill-merge --tenant-id <id> --rebuild          # 题目指纹版本升级后重建合并组（保留拆开标记与指定的主版本）
uv run jianti-admin seed-paper-presets                                 # 组卷预设 v1 播种（14 D3，幂等，迁移后跑一次）
uv run jianti-admin purge-tenants                                      # 软删除满 90 天的租户演练清单（14 B1；--apply --yes 才真删）
uv run uvicorn jianti_api.main:app --reload --port 8000
uv run arq jianti_worker.settings.WorkerSettings
```

仓库根还有 `make contract`（导出 OpenAPI → 生成前端 TS 类型 → `tsc --noEmit`）与
`make contract-check`（多一步 `git diff --exit-code`，契约漂移门），见
`docs/rebuild/06` 第三节。

### 集成测试需要宿主 PostgreSQL

`tests/integration/` 连宿主 PostgreSQL 18.6 的独立 `jianti_test` /
`jianti_test_ddl` 库（不用 testcontainers，见 `docs/rebuild/04`）。两个库由
`deploy/scripts/init-host-postgres.sql` 一并创建。跑之前设置：

```bash
export JIANTI_TEST_DATABASE_URL="postgresql+asyncpg://jianti:<POSTGRES_PASSWORD>@localhost:5432/jianti_test"
uv run pytest tests/integration -q
```

未设置该变量时 `tests/integration/` 会整体跳过（不会误连 `deploy/.env` 里的
开发库），跳过提示里带着可直接粘贴的命令。

### 生成一份新的 Alembic 迁移

```bash
cd backend
export JIANTI_TEST_DATABASE_URL="postgresql+asyncpg://jianti:<POSTGRES_PASSWORD>@localhost:5432/jianti_test"
# 在 jianti_test 上重置到空库，再对着新模型生成 diff（PSQL 换成本机实际路径）
PGPASSWORD="<POSTGRES_PASSWORD>" "$PSQL" -h localhost -U jianti -d jianti_test \
  -c "DROP SCHEMA public CASCADE; CREATE SCHEMA public;"
uv run alembic upgrade head    # 先追平到当前 head，再生成下一条 diff
uv run alembic revision --autogenerate --rev-id 000N -m "简述"
# 人工审阅：新增/修改的 FK ondelete 是否符合 docs/rebuild/04 §4.4；
# 部分索引是否带 postgresql_where；没有新的原生 ENUM 类型（应为 VARCHAR + CHECK）
uv run alembic upgrade head
```

触发器 / 函数 / 视图永远手写，不让 autogenerate 碰（`alembic/env.py` 的
`EXCLUDED_TABLES` + `include_object`）——参考 `alembic/versions/0002_invariants.py`
的写法：每个 `op.execute()` 只放一条语句（asyncpg 的 prepared statement 不接受
多语句字符串），且不用 f-string 拼 SQL（会触发 ruff 的 `S608`）。

## 全局硬规则

- **时间**：只用 `jianti_core.time.now()`，禁止裸 `datetime.now()` / `utcnow()`。所有时间列是 `timestamptz`。`tests/unit/test_time_source.py` 用 AST 扫描全部源码强制这一条。
- **错误**：用类型化异常（`jianti_core.errors`），**禁止用错误消息文案做正则匹配来决定状态码**——旧系统就是那么干的，是明确要消灭的技术债。
- **租户**：每张业务表都有 `tenant_id`（NOT NULL，没有例外——平台公共数据挂在 `kind='platform'` 的租户下，不是 `tenant_id IS NULL`，见 `docs/rebuild/04` 决策 1）；跨租户访问一律返回 **404 不是 403**。`tests/unit/test_tenant_coverage.py` 强制覆盖。
- **出入参**：camelCase（`alias_generator=to_camel`），前端不做转换。
- **测试分目录跑**：`tests/integration` 与 `tests/unit` 放进同一次 pytest 时，`test_log_redaction` 等 4 条靠 `caplog` 的单测会失败
  （集成侧触发的 `configure_logging` 把 `jianti` 日志器设成 `propagate=False`，10f 之前就如此，与业务代码无关）——按目录分别跑。

## 相关文档

| 主题 | 文档 |
|---|---|
| 包拆分与依赖规则 | `docs/rebuild/02` |
| 数据模型、迁移、领域不变量 | `docs/rebuild/04` |
| 认证与多租户 | `docs/rebuild/05` |
| API 契约、错误模型、存储 | `docs/rebuild/06` |
| 模型网关与计量 | `docs/rebuild/07` |
| 异步任务与识题管道 | `docs/rebuild/08` |
| B 端运营与学校管理（审计、邀请、可见性、公共题库、预设版本） | `docs/rebuild/14`（执行记录）、`docs/plan/14-B端-运营与学校管理-实施计划.md` |
