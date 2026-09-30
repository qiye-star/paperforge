# jianti-adapters

**实现 `jianti-domains` 定义的 Port。** 所有与外部世界打交道的代码都在这里。

> **当前状态：`db/`（04）、`auth/`（05）、`storage/`（06）、`models/`（07）、
> `queue/`（08）、`ingestion/`（08、08b）已执行。** 08b 在 `db/models/ingestion.py`
> 新增 `Page.image_hypotheses`/`Document.text_parse_result`（迁移 `0006`，均可空）；
> `ingestion/repository.py::persist_question()` 按 `QuestionDraft.
> vision_variant_payload`/`text_variant_payload` 是否存在决定要不要写对应的
> `question_extraction_variants` 行（新增 `field_diff`/`answer_source` 两列），
> `load_context()` 用 `jianti_domains.ingestion.parse_result_json.
> deserialize_parse_result()` 把 `documents.text_parse_result` 反序列化进
> `ExtractionContext`。实施见
> [`docs/rebuild/02`](../../../docs/rebuild/02-仓库骨架与包解耦.md)、
> [`docs/rebuild/07`](../../../docs/rebuild/07-模型网关与计量计费.md)、
> [`docs/rebuild/08`](../../../docs/rebuild/08-异步任务与识题管道.md)、
> [`docs/rebuild/08b`](../../../docs/rebuild/08b-双路解析与交叉校验.md)文末执行记录。
>
> 10d（`docs/rebuild/10d`）：`ingestion/repository.py` 的 `persist_question` 写 `auto_*` region（有 `manual` 就不动、
> 不再用空主框覆盖教师的主框）、逐题 `question` 事件带题号/完成数/总数/百分比（`queue/progress.py::progress_percent`
> 与快照共用）、`replace_materials`；新 `ingestion/classification_repository.py`（落库时再核一次锁）；
> `admin/seed_tag_catalog.py`；模型 `QuestionMaterial`/`QuestionTagSuggestion`、`QuestionRegion.source`、`QuestionTag.source`。
>
> 10e（`docs/rebuild/10e`）：模型 `DocumentImage`（ingestion）/`MaterialAsset`（bank）、`QuestionRegion.part`（迁移 `0011`）；
> `repository.py` 的 `replace_loose_images`（按计划写、更新 / 删除再带 `status = pending` 谓词防并发）、`_replace_auto_regions`
> 按 part、`persist_question` 不删教师绑上去的题图、`finish_run`/`replace_materials` 把绑在被删对象上的图退回 `pending`
> （`UNDECIDED_LOOSE_IMAGE`）、`load_integrity` 带待绑定图片；`admin/gc_objects.py` 引用集加 `material_assets.storage_key`、
> 诱饵集加 `document_images.image_key`。
>
> 10f（`docs/rebuild/10f`）：模型 `Document.name_key`（插入默认值由 `name` 算出）/`page_fingerprints`、`QuestionMergeGroup`（bank）与
> `Question.fingerprint`/`merge_opt_out`/`merge_group_id`（迁移 `0012`~`0014`）；新包 `bank/question_groups.py`（题目合并的全部读写：
> `document_fingerprints`、`enter_bank*`、`leave_group`/`leave_groups_for_document`、`opt_out`/`set_main`、`find_merge_targets`、
> `load_provenance`/`load_source_rows`）；`ingestion/fingerprints.py`（逐页文字指纹取数）；`admin/backfill_fingerprints.py`、
> `admin/backfill_merge.py`（含 `rebuild_merge_groups`：指纹版本升级后解散重建，保留拆开标记、恢复指定的主版本）；
> `gc_objects` 诱饵集加 `documents.name_key`。
>
> 11（`docs/rebuild/11`）：新增 `bank/diagram_raster.py`（`render_diagram_png`：`resvg-py` 把题图 SVG 栅格化成 PNG，
> D2——本机实测中文、箭头 marker、虚线均正确；新依赖 `resvg-py>=0.5`，`deploy/api.Dockerfile` 的 `runtime` 层装
> `fonts-wqy-microhei` 供容器内渲染中文）、`bank/folder_repository.py`（自定义文件夹的读写）、`bank/search_repository.py`
> （`/bank/overview` 全部聚合查询：卡片列表、`stats`/`facets`/`tags`/`sources`/`folders`，固定 18 条 SQL 不随页大小或题图
> 数量增长）、`bank/snapshots.py`（`load_variation_source` 装配变式来源快照与图片引用，`lock=True` 时 `FOR UPDATE`）、
> `bank/tags.py`（从 `routers/tags.py` 挪出的标签读写，改为公开模块方便变式生成端点复用）、`bank/bulk.py`（批量移动/删除，
> 按 R19 把每个 id 扩成整组）、`bank/variation_service.py`（生成/采用/放弃的全部落库编排：`_RunWriter` 只在运行仍处于
> 进行中状态时才写、`sweep_stale_runs` 15 分钟僵尸扫描、两阶段图形清理——先写对象存储再开事务，事务失败时删已写的 key）；
> `bank/question_groups.py`（10f 模块）新增三个公开卡片谓词（`card_condition`/`in_group_with_document`/`in_bank_condition`，
> 消掉 `listQuestions`/文件夹计数/搜索里各自一份的卡片判定）与 `main_question_id_for`（R20：变式从组主版本生成），并在
> `enter_bank` 顶部补了守卫——变式题或所属文档 `mime_type == GENERATED_DOCUMENT_MIME` 一律返回 `"single"`、不写
> `fingerprint`/`merge_group_id`（R21：`backfill-merge` 与 `PATCH .../approved` 这两条既有入口也不能把变式题拉进合并组）。
>
> 12（`docs/rebuild/12`）：模型 `PaperItem.section_id` + 唯一约束 `uq_paper_items_paper_id_position`（迁移 `0016`，整表替换式
> 保存时兜住并发写乱序）；`bank/search_repository.py` 新增公开的 `fill_pool_conditions`（R16，供 `papers/smart_fill_repository.py`
> 复用题库检索谓词，避免重写一套候选池筛选 SQL）；新包 `papers/`：`repository.py`（组卷 CRUD、`copy_paper` 整卷复制不做 R8
> 可用性校验）、`folder_repository.py`（试卷文件夹，复用顶层 `folder_tree.py`）、`template_repository.py`（我的模板，重名
> 精确匹配 409）、`smart_fill_repository.py`（候选池加载：从未被任何试卷引用的在前，其次 `created_at`，`id` 兜底）、
> `print_repository.py`（打印数据装配：按 `variant` 裁剪材料/答案图、题图与材料图批量预签名，600 秒 TTL）；
> `files_acl.py::sign_document_download_urls` 新增 `expires` 关键字参数供打印复用。

> 14（`docs/rebuild/14` 执行记录）：新增 `audit/`（`SqlAuditRepository`）、`identity/invitations.py`（`InvitationService`）、`auth/casdoor_admin.py`
> （`CasdoorAdminClient`/`UnconfiguredCasdoorAdmin`/`FakeCasdoorAdmin`，只连 `CASDOOR_ENDPOINT`，失败统一 502 且不带 URL/响应体）、`platform/`（租户与用户仓储、
> `tenant_guard.py` worker 短路）、`school/members_repository.py`、`bank/{visibility,public_bank,school_bank}.py`（**`visibility.py` 是题目可见性的唯一谓词来源**）、
> `papers/preset_repository.py`、`teaching/{roster_import,school_report_repository}.py`、`admin/{purge_tenants,seed_paper_presets,health,tag_catalog}.py`；
> `auth/membership.py` 的 `list_for_user` 过滤停用 / 软删租户。

## 结构

```
src/jianti_adapters/
├─ db/         SQLAlchemy 模型、会话、仓储实现
├─ storage/    MinIO（真实）与内存（测试替身），实现 StoragePort ——已执行
├─ admin/      运维命令：repairs.py（04）、seed_demo.py（05）、gc_objects.py（06）、reprice.py（07）、purge_tenants.py / seed_paper_presets.py（14）
├─ models/     三协议模型网关，实现 ModelPort ——已执行（07）
├─ queue/      arq 侧的租约/调度 SQL：lease/maintenance/circuit/events/progress/pool ——已执行（08）
├─ ingestion/  识题仓储 + 图片裁剪：repository.py（SqlExtractionRepository，实现
│              ExtractionRepositoryPort）、cropper.py（Pillow，实现 ImageCropPort）——已执行（08）
└─ auth/       Casdoor JWKS 校验
```

依赖：`jianti-core` + `jianti-domains`，以及 `sqlalchemy[asyncio]` / `asyncpg` / `alembic` / `minio` / `httpx` / `arq` / `cryptography` / `pillow`。

## 各子模块的关键点

### db/

- 业务模型继承 `TenantScoped`，强制带 `tenant_id`
- 仓储基类统一注入租户过滤，**接口层拿不到未过滤的 session**
- 外键删除语义有业务含义，**不要图省事全用 CASCADE**：`paper_items` / `assignment_items` / `submission_scores` 对 `questions` 是 **RESTRICT**（已被组卷或布置引用的题目不能删）
- 三个领域不变量是 PL/pgSQL 触发器

### storage/

- 文件走**预签名 POST 直传直读**（不是 PUT——PUT 没法在服务端限体积），FastAPI 进程不搬运字节
- 签发前必须校验：key 归属、路径穿越（`jianti_domains.storage_keys.parse_key`）、大小上限
- 上传后必须二次校验：`stat()` 确认存在 + Pillow 解码（`images.py::inspect_image_header`，只读 64KiB 文件头）+ **断言实际像素尺寸等于客户端声明的宽高**（这条别删，题目 bbox 全基于它）
- `S3_ENDPOINT`（容器内）与 `S3_PUBLIC_ENDPOINT`（浏览器可达）必须分开，`MinioStorage` 内部是**两个 client**，不是一个（SigV4 签 Host 头，不能对内网 endpoint 签名后字符串替换主机）
- 唯一的假实现是 `memory.py::InMemoryStorage`，没有磁盘版——真正有用的磁盘后端需要一条流式路由把字节发给浏览器，那正是这一层存在的理由要删除的东西
- `admin/gc_objects.py` 是对象回收（mark-sweep，不是引用计数）：`REFERENCED_KEY_SOURCES`/`NON_STORAGE_KEY_COLUMNS` 两张台账由 `tests/unit/test_storage_key_columns.py` 强制与 `Base.metadata` 穷举同步

### models/

对照 `lib/model-protocols.ts` 逐字段移植三种协议。三个容易丢的细节：

1. **空闲超时不是总超时**（90 秒，收到任意 delta 就重置，含 thinking）。httpx 没有内置，要用 `asyncio.wait_for` 包住每次 `__anext__`（`sse.py::iter_deltas_with_idle_timeout`）
2. **400 降级三级阶梯**：去掉 `temperature`/`response_format` 重发 → 识别 thinking 不兼容（**用第一次响应体判定，不是重发那次的**）→ 假流式网关回退非流式（`gateway.py::HttpModelGateway`）
3. **图文顺序按协议不同**：Responses 是文本在前，另两个是图在前（`jianti_domains.billing.protocols`）

Token 用量归一化要区分「缓存 token 含在总数内」与「单独上报」两种语义，照搬 `lib/model-usage.ts`
（落在 `jianti_domains.billing.usage`，不在这里——这里只有 IO）。

其余文件：`config.py`（`MODEL_KEY_ENCRYPTION_SECRET` 加载，< 16 位大声 `ValueError`）、
`secret_box.py`（AES-GCM，字节级对齐旧 `lib/secret-box.ts`）、`ssrf.py`（DNS 解析 +
私有网段判定，解析函数可注入以保持单测断网可跑）、`errors.py`（上游错误 → 固定 code，
**不用动态 `provider_http_{status}`**，上游状态码进 `extra.providerStatus`）、
`registry.py`（三级优先序 + platform union 可见性 + 解密）、`repository.py`
（`SqlModelProfileRepository`/`SqlUsageRepository`/`SqlQuotaRepository`）、
`metering.py`+`metered.py`（`ensure_quota()`/`record_usage_safe()` 组成的
`MeteredModel` 装饰器——领域服务只认识 `ModelPort`，`billing` 这个名字不出现在它的
import 里）、`probe.py`（256×256 探针图 + 连接测试）、`fake.py`（`ScriptedModel`，
`ModelPort` 唯一假实现）、`factory.py`（`get_model_gateway()`）。

`admin/reprice.py`（`jianti-admin reprice` 的实现体，07 §4.4/§7）：改了某条 profile
的单价之后，把它已有的 `usage_records` 按当前单价重新快照 + 重算 `cost_cny`，
`build_reprice_plan()`/`apply_reprice_plan()` 两段式，同 `admin/gc_objects.py` 的
"纯计划 + 薄应用" 形状。**这个命令刻意不带 production 环境禁令**——存在的理由就是
「运营在生产改价后需要重算真实账单」。

### auth/

JWT 校验强校验 `iss` 与 `aud`；JWKS 带 TTL 缓存；运营端点只接受运营池 organization 签发的 token。

### queue/（08）

`lease.py`（领取/校验/续约/释放，`SELECT ... FOR UPDATE SKIP LOCKED`）、`maintenance.py`
（`select_dispatchable` 只读容量快照 + 过期租约回收 + 暂停租户 park + `retry_wait` 到点提升）、
`circuit.py`（连续失败熔断）、`events.py`（Redis pub/sub 事件形状 + 频道/计数器 key 语法）、
`progress.py`（`ProgressBus` 发布 + `load_snapshot()` 权威快照，snapshot-first 排序）、
`pool.py`（`ArqTaskQueue` 实现 `TaskQueuePort`：HTTP 路由入队一次识题调度信号，
`jianti_api/deps.py` 用；worker 自己的 `dispatch_tick` 走 arq 塞进 ctx 的连接池，
不经过这个类）。都是纯 IO，判定逻辑在 `jianti_domains.ingestion.retry`。

### ingestion/（08、08b）

`repository.py::SqlExtractionRepository` 实现 `ExtractionRepositoryPort`——识题任务落库
唯一的 SQL 落点（含 T15 fix round 1 的每页占位行、`_insert_if_absent` 幂等 INSERT）；
`cropper.py::PillowCropper` 实现 `ImageCropPort`（Pillow 按百分比 bbox 裁剪，`StubCropper`
是测试替身）。08b：`persist_question()` 的 `_upsert_extraction_variant()` 私有方法
按 `source=vision`/`source=text` 各自的 payload 是否存在决定要不要写这一行；
`load_context()` 读 `Page.image_hypotheses`/`Document.text_parse_result` 两个新列，
后者经 `jianti_domains.ingestion.parse_result_json.deserialize_parse_result()`
转成 `ExtractionContext.text_parse_result`。

## 相关文档

`docs/rebuild/04`（数据模型）、`05`（认证）、`06`（API 契约与存储，已执行）、`07`（模型网关）、
`08`（异步任务与识题管道，已执行）、`08b`（双路解析与交叉校验）
