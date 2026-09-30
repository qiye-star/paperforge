# backend/tests/

## 职责

后端全部自动化测试（pytest + pytest-asyncio）。共 3366 条：`unit` 2040 + `api` 989 + `integration` 337（2026-09-30 实测；
未设置 PostgreSQL DSN 时 integration 跳过 330 条）。

## 目录

| 目录 | 依赖 | 数量 | 说明 |
|---|---|---|---|
| `unit/` | **无 IO**，用假 Port（`InMemoryStorage`、`ScriptedModel`、`_fake_extraction.py`） | 2040 | 领域纯逻辑、网关/SSE/SSRF、cropper、配置与目录一致性；约 10 秒；**必须断网可跑** |
| `api/` | httpx ASGI + 内存 SQLite（只建被测的表）+ 假 Port，无网络 | 989 | 端点行为、鉴权链路、错误信封、OpenAPI 契约；约 3 分钟 |
| `integration/` | 宿主 PostgreSQL（`jianti_test` / `jianti_test_ddl`）+ 内存存储 | 337 | 触发器/约束/迁移、仓储、租约并发、worker 任务、admin 命令 |

辅助文件：`conftest.py`（自动给 `integration/**` 打 `integration` mark）；`unit/golden/variation_golden.json`（变式哈希与题图 SVG 的冻结黄金夹具）；
`unit/_extraction_factories.py`、`_fake_extraction.py`、`_rsa_fixture.py`；`api/_review_seed.py`、`_learning_seed.py`、`_student_env.py`、
`_sse_test_utils.py`、`_fake_progress.py`；`integration/_seed.py`、`_grading_seed.py`、`_helpers.py`。

## 常用命令

```bash
cd backend
uv run pytest tests/unit -q                              # 断网可跑
uv run pytest tests/api -q
export JIANTI_TEST_DATABASE_URL="postgresql+asyncpg://jianti:<POSTGRES_PASSWORD>@localhost:5432/jianti_test"
uv run pytest tests/integration -q                       # 未设置则整体跳过，跳过提示带可粘贴的命令
uv run pytest -m "not integration" -q                    # 等价于 unit + api（同一次进程跑，见下面的 caplog 陷阱）
```

## 边界与约束

- **`unit/` 必须断网可跑。** 这是 `jianti-domains` 零基础设施依赖换来的收益，别破坏它。
- **`unit` 与 `integration` 分目录跑**：同一次 pytest 里，集成侧触发的 `configure_logging` 会把 `jianti` 日志器设为 `propagate=False`，
  导致 `test_log_redaction` 等 4 条靠 `caplog` 的单测失败（与业务代码无关）。
- `api/` 用 SQLite 引擎，遇到 Postgres 方言专属 SQL（如 `on_conflict_do_update`）编译不出来的写路径，留给 `integration/` 打真实 Postgres
  （例如 `/auth/exchange` 的用户写入见 `integration/test_user_sync.py`）。
- 单测沿用「只建被测模块需要的几张表」的最小 schema 模式，不要每个单测都拉 PostgreSQL。
- 断言的**具体数值必须与旧实现一致**：退避序列、重叠阈值 `0.72`、审校线 `75`、默认并发 `2`、租约 `90s`、心跳 `25s`、最大尝试 `8`；
  中文错误消息的断言改为**断言错误码**；固定夹具用真实输入数据，不自己编。
- 黄金夹具 `variation_golden.json` 是冻结的（生成脚本已随旧系统删除，见 tag `legacy-nextjs-final`），**不许手算/手改**。

## 当前落地范围

必须存在且已存在的关键测试：

| 测试 | 验证什么 |
|---|---|
| `integration/test_invariants.py` | 三个领域不变量触发器 |
| `unit/test_integrity.py` | reviewReady 判定（缺页/跳号/非法题号/零题目/待绑定图片） |
| `integration/test_lease.py`、`test_grading_lease.py` | 僵尸 worker 无法写入；过期租约被回收 |
| `integration/test_claim_concurrency.py` | 多个 worker 并发领取无重复 |
| `unit/test_variation_hash.py`、`test_diagrams.py`、`test_comparable_stem.py` | **黄金测试**，逐字节对齐旧 JS 实现 |
| `unit/test_tenant_coverage.py` | 遍历全部表，除白名单外均有 `tenant_id` |
| `unit/test_policy.py` | 覆盖 `docs/rebuild/01` 权限矩阵每一格 |
| `unit/test_time_source.py` | AST 扫描禁止裸 `datetime.now()` |
| `unit/test_storage_key_columns.py` | 存 key 的列台账与 `Base.metadata` 同步 |
| `unit/test_taxonomy_parity.py`、`test_paper_preset_parity.py` | 与前端 TS 源码的一致性 |
| `api/test_openapi_contract.py` | OpenAPI 契约（operationId 稳定、分页形状等） |
| `integration/test_student_isolation.py`、`test_practice_isolation.py` | 学生数据隔离 |

覆盖率目标：`jianti_domains` 不低于 85%；adapters 与 api 靠集成与契约测试覆盖，不强求行覆盖率。CI 尚未接入（15 阶段）。

## 相关文档

`docs/rebuild/04`（不变量与迁移）、`docs/rebuild/15`（质量保障与上线）、`docs/legacy`（旧测试的规格来源，旧 `tests/*.test.mjs` 在 tag `legacy-nextjs-final`）。
