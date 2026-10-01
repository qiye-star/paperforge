# backend/

## 职责

Python 后端，uv workspace，5 个可独立安装的包：`jianti-core`（配置/错误/基础类型）→ `jianti-domains`（业务规则 +
Port）→ `jianti-adapters`（DB/存储/模型/队列/认证的实现）→ `jianti-api`（FastAPI）/ `jianti-worker`（arq 进程 +
`jianti-admin` CLI）。多租户、多角色（平台运营 / 学校管理 / 教师 / 学生）在线平台的服务端。

> 代码注释里的「旧系统 lib/…、app/…」均指 tag `legacy-nextjs-final`。这些是移植来源的出处说明，保留即可，不要当作现存路径去找。

## 目录

```
backend/
├─ packages/
│  ├─ jianti-core/       配置、错误、时间、ID                     → packages/jianti-core/CLAUDE.md
│  ├─ jianti-domains/    六个领域的纯逻辑 + Port 定义（零 IO）      → packages/jianti-domains/CLAUDE.md
│  ├─ jianti-adapters/   SQLAlchemy 模型/仓储、MinIO、模型网关、队列 SQL、Casdoor → packages/jianti-adapters/CLAUDE.md
│  ├─ jianti-api/        FastAPI 装配层（25 个 router 模块）         → packages/jianti-api/CLAUDE.md
│  └─ jianti-worker/     两个 arq worker 进程 + jianti-admin CLI     → packages/jianti-worker/CLAUDE.md
├─ alembic/              迁移：versions/0001 ~ 0022（49 张表 + 触发器 + 视图），env.py
├─ tests/                unit / api / integration 三层              → tests/CLAUDE.md
├─ scripts/              开发与基准脚本（见下）
├─ setup.cfg             import-linter 的 4 条契约
└─ pyproject.toml        workspace、ruff、mypy、pytest 配置
```

`scripts/`（都不是运行时代码，不被包 import）：`dev_login.py`（无头 PKCE 登录拿 token，开发用）、
`add_model_profile_local.py`（本地给示例教师加模型配置）、`bench_08b.py`（识题管道真实基准）、
`score_against_gold.py`（只读库，对照 `docs/pdf_test/gold/` 按字段打分）、`refresh_model_catalog.py`
（刷新 `models.dev` 模型目录快照）。

**B 端运营与学校管理（14 阶段，`docs/rebuild/14`；计划 `docs/plan/14-B端-运营与学校管理-实施计划.md`）**要点：

- 迁移 `0021`（`tenants.deleted_at`、新表 `invitations`/`audit_logs`/`paper_preset_versions`、`model_profiles.is_default`、
  `tag_catalog.parent_id/sort_order/retired_at`、`questions.adopted_from_id`；新表均 `tenant_id NOT NULL` + RESTRICT）。
- `Action` 27 → 32（`QUESTION_MODERATE_SCHOOL`/`SCHOOL_REPORT_VIEW`/`TAG_CATALOG_MANAGE`/`PRESET_MANAGE`/`PLATFORM_USER_MANAGE`），矩阵仍 128 格。
- 新错误类（`jianti_core/errors.py` 末尾，`test_error_catalog` 有表）：`account_disabled`/`tenant_disabled` 403；`casdoor_admin_unavailable` 503、
  `casdoor_admin_failed` 502；`invitation_*` 四个；`cannot_disable_self`、`tenant_name_mismatch`/`tenant_deleted`/`tenant_not_deleted`/
  `tenant_restore_window_passed`、`last_school_admin`、`class_teachers_invalid`、`roster_invalid`、`question_not_in_bank`、`tag_in_use`/`tag_name_taken`/
  `tag_parent_invalid`、`adopt_asset_missing`、`preset_version_not_draft`/`preset_version_not_published`/`preset_last_published`、`model_profile_disabled`。
- 新模块：`jianti_domains/audit.py`（`AuditAction`、`scrub_detail`）、`identity/{ports.py::CasdoorAdminPort,invitations.py}`、`bank/public_bank.py`、
  `papers/{preset_definition.py,preset_v1.json}`、`teaching/{roster_csv.py,school_reports.py}`；`jianti_adapters/{audit/,identity/invitations.py,
  auth/casdoor_admin.py,platform/,school/,bank/{visibility,public_bank,school_bank}.py,papers/preset_repository.py,teaching/{roster_import,school_report_repository}.py,
  admin/{purge_tenants,seed_paper_presets,health,tag_catalog}.py}`；`jianti_api/audit.py::audit()` + 一任务一个的 `routers/{platform_*,school_*,roster_import,
  question_visibility,paper_presets}.py`（`/platform/*` 挂 `require_ops`，`/school/*` 走 `require(Action.*)`），schema 各在 `jianti_api/*_schemas.py`。
  **不再有契约占位端点**（`NotImplementedYetError` 类保留供以后契约先行用）。
- **可见性谓词是单点**：`jianti_adapters/bank/visibility.py::question_visible_condition(tenant_id, user_id)` = 自己创建 ∪ 同租户 `school` ∪ 平台 `public`；
  题库 / 组卷 / 打印 / 作业快照 / 练习池 / `files_acl` / `bucket_for` / 按题 id 的端点都走它，新增读取题目的查询不要自己写租户谓词。已进卷 / 作业的题只看
  `tenant ∈ {本租户, 平台}`（R5，下架不影响旧卷）。
- 公共题 = 采纳时复制到平台租户（`bank/public_bank.py::adopt_question`，`adopted_from_id` 反查与幂等）；租户侧按 `question_id` 引用；没有删除端点。
- 停用强制：`membership.list_for_user` 过滤 `tenants.status/deleted_at`，`current_user` 查 `users.status`，worker 入口 `platform/tenant_guard.py` 短路。
- Casdoor 管理 API：`Settings.casdoor_mgmt_client_id/secret`（`CASDOOR_MGMT_CLIENT_ID/SECRET`，可空；`deps.get_casdoor_admin()` 缺凭据返回 503 桩，测试用
  `FakeCasdoorAdmin` + `dependency_overrides`）；`jianti_core.logging` 对 `httpx`/`httpcore` 与 JSON 日志脱敏 `clientSecret=…`。
- 新依赖 `python-multipart`（名册导入）；新 CLI `jianti-admin purge-tenants`（默认演练）、`jianti-admin seed-paper-presets`。
- `/healthz` 只返回 `{"status":"ok"}`；`GET /platform/health` 聚合 DB/Redis/MinIO/队列/磁盘/模型。
- 测试：`tests/api/test_admin_authz_matrix.py` 从 `ALL_ROUTERS` 遍历全部新增端点 × 各角色（新路由缺 POLICY 条目会失败）；新增 `/platform/*` 端点仍要追加进
  `test_platform_models.py::_BIZ_BLOCKED_REQUESTS`。宿主 `jianti_test` 已升到 `0022`，停在旧 head 的并行分支需先 `alembic downgrade 0021`。
- 终审修复（Z3）：原卷归上传者所有——`jianti_api/document_access.py::owned_document_conditions` 是文档端点 / 答案卷来源 /
  `files_acl` 写分支的唯一归属谓词（教师只碰自己上传的，别人的 404）；迁移 `0022` 把去重唯一索引收窄到
  `tenant_id + created_by + checksum`。题目写路径只给有效创建者（`created_by_condition`），校管读文档对象只放行本校 `school`
  或已被引用的题图；邀请接受只认 `casdoor_id`；派发查询排除停用 / 软删租户。
- 账号资料（`routers/account_profile.py`）：`PATCH /platform/users/{id}`（运营改显示名 / 邮箱）、`PUT /school/students/{id}/email`（校管 / 任教教师绑定或解绑学生邮箱）；
  `POST /classes/{id}/students` 带 `username` 时同时开通学生登录账号（响应 `AddedClassStudentOut` 含一次性 `initialPassword`，`Cache-Control: no-store`）；
  `PATCH /platform/tenants/{id}` 的 `kind` 切换学校 / 个人模式（`tenants.kind` 与 `tenant_settings.teacher_mode` 成对改）。
  **账号服务是事实来源**：登录时 `auth.sync.upsert_user` 会用 token 的 email / 显示名覆盖本地镜像，所以改资料必须先 `CasdoorAdminPort.update_user` 再改本地（`identity/profile_update.py`）。
  学生占位邮箱 `{用户名}@student.invalid`（`jianti_domains/identity/accounts.py`）；新错误码 `username_taken` / `email_taken` / `student_already_has_account`（409），新审计 `user.update_profile` / `student.account_create`。
- 已知问题与未验证项（Casdoor 管理 API 语义、真实栈验收）见 `docs/rebuild/14` 执行记录。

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

**六个领域之间也不许互相 import**（`bank` 不能 import `teaching`）——这条契约同时管两处：
`jianti_domains.*` 六个子包（identity/ingestion/bank/papers/teaching/billing），以及
`jianti_adapters.db.models.*` 六个同名子模块。跨领域协作由 `jianti-api` 或 `jianti-worker` 的应用服务编排；
需要被多个领域共用的东西放 `jianti_domains` 顶层兄弟模块（`enums.py`、`taxonomy.py`、`folder_tree.py`、
`task_retry.py`、`json_output.py`、`text_compare.py`、`storage_keys.py`、`ports.py`、`model_calls.py`），
契约只约束那六个子包，顶层模块六个领域都能合法 import。

违反时 `uv run lint-imports` 失败（4 条契约：分层方向、领域互不依赖、领域层不碰基础设施、数据模型互不 import）。

**Windows 开发机注意**：`uv run lint-imports` 写缓存文件时会撞上 `configparser`/`open()` 的 Windows ANSI 编码默认值
（本仓库中文注释很多，踩中概率高）。命令前加 `PYTHONUTF8=1`。

## 常用命令

```bash
uv sync --all-packages                       # 安装
PYTHONUTF8=1 uv run lint-imports             # 依赖方向契约（4 条，见 setup.cfg）
uv run ruff check .                          # 风格（行宽 110）
PYTHONUTF8=1 uv run mypy packages/*/src      # 类型（根 Makefile 的 lint-be 就是这三条）
uv run pytest tests/unit -q                  # 断网可跑（约 2040 条）
uv run pytest tests/api -q                   # ASGI + 内存 SQLite，无网络（约 989 条，约 3 分钟）
uv run pytest tests/integration -q           # 需要宿主 PostgreSQL，未设 DSN 时整体跳过（337 条）
uv run alembic upgrade head                  # 迁移，读 jianti_core.config.settings.database_url
uv run uvicorn jianti_api.main:app --reload --port 8000
uv run arq jianti_worker.settings.WorkerSettings           # 识题 worker（队列 jianti:extract 一侧）
uv run arq jianti_worker.grading_settings.GradingWorkerSettings   # 批改 worker（队列 jianti:grade）
```

`jianti-admin`（`jianti_worker/admin_cli.py`，实现体在 `jianti_adapters.admin.*`）：

```bash
uv run jianti-admin repair --list                          # 运维修复（docs/rebuild/04 §4.6）
uv run jianti-admin seed-demo ...                          # 开发用示例数据（仅开发环境）
uv run jianti-admin seed-tag-catalog                       # 预置标签播种到平台租户，幂等（10d）
uv run jianti-admin reclassify ...                         # 已识别文档重跑学科判定 + 标签分类（会产生模型费用）
uv run jianti-admin gc-objects --dry-run                   # 对象回收 mark-sweep（06 §4.6）
uv run jianti-admin reprice --profile-id <id> --dry-run    # 历史用量重算（07 §4.4）
uv run jianti-admin backfill-creator --tenant-id <id> --user-id <id>   # 补记漏掉的上传者
uv run jianti-admin backfill-fingerprints --tenant-id <id>             # 补逐页文字指纹（10f §三，默认 dry-run）
uv run jianti-admin seed-paper-presets                         # 组卷预设 v1 播种，幂等（14），迁移后跑一次
uv run jianti-admin purge-tenants                          # 软删满 90 天租户的演练清单（14；--apply --yes 才真删）
uv run jianti-admin backfill-merge --tenant-id <id> [--rebuild]        # 补题目指纹/建合并组（10f §四）；指纹版本升级后加 --rebuild
```

仓库根还有 `make lint-be` / `make test-be` / `make contract`（导出 OpenAPI → 生成前端 TS 类型 → `tsc --noEmit`）与
`make contract-check`（多一步 `git diff --exit-code`，契约漂移门），见 `docs/rebuild/06` 第三节。

### 生成一份新的 Alembic 迁移

```bash
cd backend
export JIANTI_TEST_DATABASE_URL="postgresql+asyncpg://jianti:<POSTGRES_PASSWORD>@localhost:5432/jianti_test"
# 在 jianti_test 上重置到空库，再对着新模型生成 diff（PSQL 换成本机实际路径）
PGPASSWORD="<POSTGRES_PASSWORD>" "$PSQL" -h localhost -U jianti -d jianti_test \
  -c "DROP SCHEMA public CASCADE; CREATE SCHEMA public;"
uv run alembic upgrade head    # 先追平到当前 head，再生成下一条 diff
uv run alembic revision --autogenerate --rev-id 00NN -m "简述"
# 人工审阅：新增/修改的 FK ondelete 是否符合 docs/rebuild/04 §4.4；
# 部分索引是否带 postgresql_where；没有新的原生 ENUM 类型（应为 VARCHAR + CHECK）
uv run alembic upgrade head
```

触发器 / 函数 / 视图永远手写，不让 autogenerate 碰（`alembic/env.py` 的 `EXCLUDED_TABLES` + `include_object`，
目前排除 `document_integrity` / `document_section_integrity` 两个视图）——参考 `0002_invariants.py`：每个
`op.execute()` 只放一条语句（asyncpg 的 prepared statement 不接受多语句字符串），且不用 f-string 拼 SQL（ruff `S608`）。
枚举列一律 VARCHAR + 具名 CHECK；改 CHECK 取值时先摘旧再建（参考 `0017`、`0020`）。

### 集成测试需要宿主 PostgreSQL

`tests/integration/` 连宿主 PostgreSQL 18.6 的独立 `jianti_test` / `jianti_test_ddl` 库（不用 testcontainers，见
`docs/rebuild/04`；两个库由 `deploy/scripts/init-host-postgres.sql` 创建）。未设置 `JIANTI_TEST_DATABASE_URL`
时整体跳过（不会误连 `deploy/.env` 里的开发库），跳过提示里带着可直接粘贴的命令。

**并行分支注意**：宿主测试库升级到某个迁移之后，仍停在旧 head 的分支要先 `uv run alembic downgrade <旧 head>`
再跑集成测试。

## 边界与约束（全局硬规则）

- **时间**：只用 `jianti_core.time.now()`，禁止裸 `datetime.now()` / `utcnow()`。所有时间列是 `timestamptz`。
  `tests/unit/test_time_source.py` 用 AST 扫描全部源码强制这一条。
- **错误**：用类型化异常（`jianti_core.errors`），**禁止用错误消息文案做正则匹配来决定状态码**——旧系统就是那么干的，是明确要消灭的技术债。
- **租户**：每张业务表都有 `tenant_id`（NOT NULL，没有例外——平台公共数据挂在 `kind='platform'` 的租户下，不是
  `tenant_id IS NULL`，见 `docs/rebuild/04` 决策 1）；跨租户访问一律返回 **404 不是 403**。`tests/unit/test_tenant_coverage.py` 强制覆盖。
- **出入参**：camelCase（`alias_generator=to_camel`），前端不做转换。
- **运营池与业务池隔离**：运营端点只接受运营池 organization 签发的 token（`jianti_adapters/auth`）。
- **worker 不调用自己的 API**：HTTP 路由与 arq 任务都只是 `jianti_domains` 服务函数的调用方。
- **跨语言对齐**：变式内容哈希与题图 SVG 与旧 JS 逐字节一致，黄金夹具 `tests/unit/golden/variation_golden.json` 是冻结的，不许手改。
- **测试分目录跑**：`tests/integration` 与 `tests/unit` 放进同一次 pytest 时，`test_log_redaction` 等 4 条靠 `caplog` 的单测会失败
  （集成侧触发的 `configure_logging` 把 `jianti` 日志器设成 `propagate=False`，与业务代码无关）——按目录分别跑。
- 新增业务表/列时同时检查：`Base.metadata` 覆盖（`test_tenant_coverage.py`）、存储 key 列台账
  （`test_storage_key_columns.py` 与 `gc_objects` 的引用集同步）、时间列类型（`test_timestamp_columns.py`）。

## 当前落地范围

阶段 02～14 全部已执行；15（质量保障与上线）尚未开始。
`grep -rn NotImplementedYetError packages/` 是剩余占位清单：目前没有占位端点（类本身保留，供以后契约先行用）。

| 阶段 | 落地内容（细节见对应包的 CLAUDE.md 与 `docs/rebuild/NN` 文末执行记录） |
|---|---|
| 02 | 仓库骨架、包拆分、4 条 import-linter 契约 |
| 04 | 数据模型（46 张表）、迁移 `0001`~`0003`、三个 PL/pgSQL 不变量触发器、完整性视图、`jianti-admin repair` |
| 05 | Casdoor JWT/JWKS 校验、OIDC 交换刷新、用户镜像、`identity/policy.py`（Action 覆盖权限矩阵，14 阶段增至 32 个）、`seed-demo` |
| 06 | RFC7807 错误信封、统一分页、契约管线（`make contract`）、存储层（`storage_keys` + `MinioStorage`/`InMemoryStorage` + `/files`）、`gc-objects` |
| 07 | 三协议模型网关、计量装饰器、配额/计费纯逻辑、`/models` `/usage` `/platform/model-profiles`、`reprice`；迁移 `0004` |
| 08 / 08b | arq 识题队列（租约/熔断/退避）、识题服务层、SSE 进度；08b 双路（路径 A 文字层 + 视觉）交叉校验；迁移 `0005` `0006` |
| 10 / 10c | 教师端导入与审核后端、答案卷补充导入、模型配置与用量、模型目录快照；迁移 `0007` |
| 10d / 10e / 10f | 审核台细化与分类（`0008`~`0010`）、题图归属与答案区（`0011`）、导入查重与题目合并（`0012`~`0014`） |
| 11 | 题库总览、文件夹、变式两阶段工作流与题图 DSL；迁移 `0015` |
| 12 | 组卷、试卷库/模板/文件夹、智能补题、打印数据；迁移 `0016` |
| 13 | 学生端作业闭环：班级/学生/作业/提交/AI 批改（独立 `jianti:grade` 队列与 `grading-worker`）/错题本/自主练习/评语模板/作业码；迁移 `0017`~`0019` |
| 13c | 作业交后重练（`practice_sessions.mode = assignment_retry`）；迁移 `0020` |
| 14 | B 端运营与学校管理：审计、邀请、Casdoor 管理 API、租户/用户/模型/配额/预设版本/标签库/公共题库/学校报表、题目可见性、名册导入、软删租户清理；迁移 `0021`~`0022`，CLI `purge-tenants` / `seed-paper-presets` |

迁移链（`alembic/versions/`）：`0001_initial_schema` → `0002_invariants` → `0003_platform_tenant` → `0004_model_gateway` →
`0005_extraction_runtime` → `0006_dual_path_extraction` → `0007_stage10_documents` → `0008_question_region_source` →
`0009_tagging_and_suggestions` → `0010_question_materials` → `0011_loose_images_and_answer_regions` → `0012_document_name_key` →
`0013_document_page_fingerprints` → `0014_question_merge_groups` → `0015_variation_run_mode_and_creator` →
`0016_paper_item_sections` → `0017_assignment_loop` → `0018_comment_templates` → `0019_assignment_join_code` → `0020_assignment_retry` → `0021_admin_stage14` → `0022_document_owner_dedup`。

## 相关文档

| 主题 | 文档 |
|---|---|
| 路线图、已拍板决策、风险登记册 | `docs/rebuild/00-ROADMAP.md` |
| 包拆分与依赖规则 | `docs/rebuild/02` |
| 数据模型、迁移、领域不变量 | `docs/rebuild/04` |
| 认证与多租户 | `docs/rebuild/05` |
| API 契约、错误模型、存储 | `docs/rebuild/06` |
| 模型网关与计量 | `docs/rebuild/07` |
| 异步任务与识题管道（含 08b 双路） | `docs/rebuild/08`、`08b` |
| 教师端导入/审核/题库/组卷 | `docs/rebuild/10`、`10c`~`10f`、`11`、`12` |
| 学生端作业闭环 | `docs/rebuild/13`、`docs/plan/13`、`docs/plan/13c` |
| B 端运营与学校管理 | `docs/rebuild/14`（执行记录）、`docs/plan/14-B端-运营与学校管理-实施计划.md` |
| 待做 | `15`（质量保障与上线）、`16`（真实题库验证） |
