# jianti-adapters

## 职责

**实现 `jianti-domains` 定义的 Port。** 所有与外部世界（PostgreSQL、MinIO、模型 HTTP API、Redis/arq、Casdoor）打交道的代码都在这里。

## 目录

```
src/jianti_adapters/
├─ db/         base/engine/session/mixins/types/repository + enums.py（回导出 domains 的共享枚举）
│  └─ models/  identity / ingestion / bank / papers / teaching / billing 六个领域模块，共 49 张表（互不 import）
├─ auth/       apps（四个 Casdoor application 注册表）、claims、discovery、jwks、verify、oidc、sync、membership（`list_for_user` 过滤停用/软删租户）、casdoor_admin（管理 API 客户端 + Unconfigured/Fake 实现）
├─ storage/    config、factory、images、validation、memory（InMemoryStorage）、minio_storage（MinioStorage）
├─ models/     三协议模型网关：gateway、sse、errors、ssrf、secret_box、config、registry、repository、metering、
│              metered、probe、fake（ScriptedModel）、factory、catalog、discovery、catalog_data/（presets.json、models_dev.json 快照）
├─ queue/      lease、maintenance、circuit、events、progress、pool（识题）+ grading_lease、grading_maintenance（批改）
├─ ingestion/  repository（SqlExtractionRepository）、cropper（PillowCropper）、fingerprints、classification_repository
├─ bank/       visibility（题目可见性的唯一谓词来源）、public_bank、school_bank、question_groups、search_repository、folder_repository、snapshots、tags、bulk、variation_service、diagram_raster
├─ papers/     preset_repository、repository、folder_repository、template_repository、smart_fill_repository、print_repository
├─ teaching/   students、classes_repository、assignments_repository、snapshots、question_snapshots、answers_repository、
│              submission_service、grading_repository、review_repository、report_repository、mistakes_repository、
│              practice_repository、retry_repository、comment_templates_repository、join_code、roster_import、school_report_repository
├─ audit/      SqlAuditRepository
├─ identity/   invitations（InvitationService）
├─ platform/   租户与用户仓储、tenant_guard（worker 入口对停用/软删租户短路）
├─ school/     members_repository
└─ admin/      repairs、seed_demo、seed_tag_catalog、gc_objects、reprice、backfill_creator、backfill_fingerprints、backfill_merge、purge_tenants、seed_paper_presets、health、tag_catalog
```

依赖：`jianti-core` + `jianti-domains`，以及 `sqlalchemy[asyncio]` / `asyncpg` / `alembic` / `minio` / `httpx` / `arq` / `cryptography` / `pillow` / `resvg-py`。

## 常用命令

```bash
cd backend
uv run pytest tests/unit -q                 # 网关、SSE、SSRF、cropper、storage 假实现、租约纯逻辑等断网可跑
uv run pytest tests/api -q                  # 用内存 SQLite 只建被测的表
uv run pytest tests/integration -q          # 仓储、触发器、迁移、租约并发：需要 JIANTI_TEST_DATABASE_URL
uv run alembic upgrade head
```

## 边界与约束

### db/

- 业务模型继承 `TenantScoped`，强制带 `tenant_id`；仓储基类统一注入租户过滤，**接口层拿不到未过滤的 session**
- 外键删除语义有业务含义，**不要图省事全用 CASCADE**：`paper_items` / `assignment_items` / `submission_scores` 对 `questions` 是 **RESTRICT**（已被组卷或布置引用的题目不能删）
- 三个领域不变量是 PL/pgSQL 触发器；`document_integrity` / `document_section_integrity` 是手写视图（autogenerate 忽略）
- 枚举列 = VARCHAR + 具名 CHECK；模型按领域拆成 6 个模块，`db-model-isolation` 契约禁止互相 import
- 对象 key 列台账：`admin/gc_objects.py` 的 `REFERENCED_KEY_SOURCES` / `NON_STORAGE_KEY_COLUMNS` 由 `tests/unit/test_storage_key_columns.py`
  强制与 `Base.metadata` 穷举同步，新增存 key 的列必须登记

### storage/

- 文件走**预签名 POST 直传直读**（不是 PUT——PUT 没法在服务端限体积），FastAPI 进程不搬运字节
- 签发前必须校验：key 归属、路径穿越（`jianti_domains.storage_keys.parse_key`）、大小上限
- 上传后必须二次校验：`stat()` 确认存在 + Pillow 解码（`images.py::inspect_image_header`，只读 64KiB 文件头）+ **断言实际像素尺寸等于客户端声明的宽高**（这条别删，题目 bbox 全基于它）
- `S3_ENDPOINT`（容器内）与 `S3_PUBLIC_ENDPOINT`（浏览器可达）必须分开，`MinioStorage` 内部是**两个 client**（SigV4 签 Host 头，不能对内网 endpoint 签名后字符串替换主机）
- 唯一的假实现是 `memory.py::InMemoryStorage`，没有磁盘版

### models/

三协议（OpenAI Chat Completions / Responses / Anthropic Messages）网关。容易丢的细节：

1. **空闲超时不是总超时**（90 秒，收到任意 delta 就重置，含 thinking）。httpx 没有内置，用 `asyncio.wait_for` 包住每次 `__anext__`（`sse.py::iter_deltas_with_idle_timeout`）
2. **400 降级三级阶梯**：去掉 `temperature`/`response_format` 重发 → 识别 thinking 不兼容（**用第一次响应体判定，不是重发那次的**）→ 假流式网关回退非流式（`gateway.py::HttpModelGateway`）
3. **图文顺序按协议不同**：Responses 是文本在前，另两个是图在前（`jianti_domains.billing.protocols`）
4. Token 用量归一化要区分「缓存 token 含在总数内」与「单独上报」两种语义（落在 `jianti_domains.billing.usage`，这里只有 IO）
5. 领域服务/路由只认 `ModelPort`，拿到的必须是 `MeteredModel`（`ensure_quota()` / `record_usage_safe()`），**不要直接用 `get_model_gateway()` 的裸网关**——会跳过配额与用量
6. `secret_box.py`（AES-GCM，字节级对齐旧实现）、`config.py`（`MODEL_KEY_ENCRYPTION_SECRET`，< 16 位大声 `ValueError`）、
   `ssrf.py`（DNS 解析 + 私有网段判定，解析函数可注入以保持单测断网）、`errors.py`（上游错误 → 固定 code，**不用动态
   `provider_http_{status}`**，状态码进 `extra.providerStatus`）、`registry.py`（三级优先序 + platform union 可见性 + 解密）
7. 模型目录快照 `catalog_data/models_dev.json` 由 `scripts/refresh_model_catalog.py` 刷新并提交，生产运行时不联网拉取

### auth/

JWT 校验强校验 `iss` 与 `aud`，带 60 秒时钟偏差容忍（失败原因以 WARNING 记到 `jianti.auth`，不记 token）；JWKS 带 TTL 缓存；
运营端点只接受运营池 organization 签发的 token。`apps.py` 是**四个** Casdoor application（管理后台同时接受学校管理员与平台运营，
Casdoor 的 `Application.Organization` 是单值字段）。Casdoor 把整个 user 对象内联进 JWT，组织名在 `owner` 而不是 `organization`（`claims.py`）。
成员关系（`membership.py`）只读，建立成员是 14 阶段的事。

### queue/

`lease.py`（领取/校验/续约/释放，`SELECT ... FOR UPDATE SKIP LOCKED`）、`maintenance.py`（容量快照 + 过期租约回收 + 暂停租户 park +
`retry_wait` 到点提升）、`circuit.py`（连续失败熔断，`CircuitColumns` 参数化，识题与批改共用）、`events.py`（Redis pub/sub 事件形状 +
频道/计数器 key）、`progress.py`（`ProgressBus` + `load_snapshot()` 权威快照，snapshot-first）、`pool.py`（`ArqTaskQueue` 实现
`TaskQueuePort`，`enqueue_signal` 通用入队；队列名 `jianti:extract`、`jianti:grade`；保留 `_conformance_check` 静态一致性校验）。
批改队列**另起一套表专属 SQL**（`grading_lease.py` / `grading_maintenance.py`，操作 `grading_runs` 等），不改识题队列模块。
都是纯 IO，判定逻辑在 `jianti_domains.ingestion.retry` / `task_retry`。**每个写事务内都要重新校验租约**。

### ingestion/

`repository.py::SqlExtractionRepository` 实现 `ExtractionRepositoryPort`——识题落库的唯一 SQL 落点：每页占位行、`_insert_if_absent` 幂等 INSERT；
`persist_question()` 按 payload 是否存在写 `question_extraction_variants`（vision/text 两路）、写 `auto_*` 区域（有 `manual` 就整段不动，不覆盖教师的主框）；
`replace_materials`、`replace_loose_images`（更新/删除带 `status = pending` 谓词防并发）、`finish_run` 对账；`load_context()` 反序列化
`documents.text_parse_result`。`cropper.py::PillowCropper` 实现 `ImageCropPort`（按百分比 bbox 裁剪）。`classification_repository.py` 落库时再核一次锁。

### bank/

`question_groups.py` 是题目合并的全部读写（`enter_bank*`、`leave_group*`、`opt_out`/`set_main`、`find_merge_targets`）与三个公开卡片谓词
（`card_condition`/`in_group_with_document`/`in_bank_condition`）；`enter_bank` 顶部守卫——变式题或合成文档一律 `"single"`（R21）。
`search_repository.py` 的 `/bank/overview` 固定 18 条 SQL，不随页大小增长；`fill_pool_conditions` 被 `papers/smart_fill_repository.py` 复用。
`variation_service.py`：`_RunWriter` 只在运行仍进行中时写、`sweep_stale_runs` 15 分钟僵尸扫描、两阶段图形清理（先写对象存储再开事务，
失败时删已写 key）。`diagram_raster.py` 用 `resvg-py` 栅格化题图 SVG，容器内需 `fonts-wqy-microhei`。

### papers/ 与 teaching/

`papers/print_repository.py` 按 `variant` 裁剪材料/答案图、批量预签名（600 秒）；`copy_paper` 整卷复制不做可用性校验。
`teaching/` 学生数据隔离的第一道关在仓储：每条读写提交的查询同时带 `tenant_id` 与 `student_id`（`answers_repository`）；作业题目是布置时刻的快照
（`snapshots.py`），练习与错题本读题库当前内容（`question_snapshots.py`，同形）；`submission_service` 交卷状态机；`join_code.py` 学生凭作业码领作业；
`retry_repository.py` 作业交后重练（13c）。批改模型配置解析 `resolve_profile(personal_fallback_owner_id=…)`：全校默认 → 布置老师个人配置 → 平台池。

### admin/

`gc_objects.py` mark-sweep 对象回收；`reprice.py` 两段式 `build_reprice_plan()`/`apply_reprice_plan()`，**刻意不带 production 环境禁令**（存在的理由就是生产改价后重算）；
`backfill_*` 默认演练；`seed_demo.py` 仅开发环境；`repairs.py` 注册式修复项。

## 当前落地范围

`db`（04）、`auth`（05）、`storage`（06）、`models`（07、10c）、`queue`（08、13）、`ingestion`（08、08b、10d~10f）、`bank`（10f、11）、
`papers`（12）、`teaching`（13、13c）、`admin`（04~10f）均已落地；无骨架目录。尚未做的是 14 阶段的成员邀请/名单导入与跨租户账单聚合。

## 相关文档

`docs/rebuild/04`（数据模型）、`05`（认证）、`06`（API 契约与存储）、`07`（模型网关）、`08` / `08b`（队列与识题）、`10c`~`10f`、`11`、`12`、`13`；`docs/plan/13c`。
