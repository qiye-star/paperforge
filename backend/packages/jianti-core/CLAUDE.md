# jianti-core

## 职责

**最底层，不依赖任何其他 jianti 包。** 只放跨领域共用的基础设施级定义：配置读取、错误类型与错误码、时间源、ID 生成、
日志、跨领域值对象。

## 目录

```
src/jianti_core/
├─ config.py    pydantic-settings，读环境变量（所有变量必须在 deploy/.env.example 里声明；密钥类用 SecretStr）
├─ errors.py    类型化异常（约 70 个类，每个带 code / status / retryable / default_message），错误码的唯一定义处
├─ ids.py       new_ulid() / new_request_id()
├─ logging.py   JsonFormatter + configure_logging()（含敏感字段脱敏）
├─ time.py      全系统唯一时间源 now()
└─ types.py     跨领域值对象：PLATFORM_TENANT_ID、Role（四个角色标识符）
```

## 常用命令

```bash
cd backend
uv run pytest tests/unit -q          # core 的测试都在 tests/unit（test_time_source / test_ids / test_logging / test_log_redaction / test_error_catalog …）
```

## 边界与约束

| 放 | 不放 |
|---|---|
| 配置读取 | 任何业务规则 |
| 异常类型与错误码 | 任何 IO |
| 时间与 ID 生成 | 数据库模型 |
| 跨领域值对象（`Role`、`PLATFORM_TENANT_ID`） | 只有单个领域用的类型（放对应 domain） |

依赖：允许 `pydantic`、`pydantic-settings`；禁止其他 jianti 包、`sqlalchemy`、`httpx`、`fastapi`、`minio`、`arq`。

**1. `time.now()` 是全系统唯一时间源**

```python
def now() -> datetime:
    return datetime.now(timezone.utc)   # 必须带 tzinfo
```

裸 `datetime.now()` / `utcnow()` 由 ruff 的 banned-api 与 `tests/unit/test_time_source.py`（AST 扫描全部源码）拦截。
原因见 `docs/rebuild/04` 的「时间戳整体审计」——旧系统用 ISO 字符串做字典序比较，改 `timestamptz` 时必须成组改，漏一处就静默出错。

**2. `errors.py` 是错误码的唯一定义处**

每个异常带 `code` / `status` / `retryable`（部分带 `retry_after_seconds`）。前端只认 `code`，不认文案；
**禁止用错误消息文案做正则匹配来决定状态码**。旧系统 14 条错误行为的对照表在 `docs/rebuild/06` §1.4，
之后每个阶段按需追加（13 加了 `assignment_closed`/`assignment_past_due`/`student_account_linked`/`student_not_linked`/
`GradingOutputInvalidError` 等）。API 侧的映射在 `jianti_api/errors.py`，`tests/unit/test_error_catalog.py` 校验目录完整。
`NotImplementedYetError(stage="NN")` 用于契约占位端点，是仍待实现功能的 TODO 清单（`grep -rn NotImplementedYetError`）。

**3. `Role` 放在 core 而不是 identity**——`domain-isolation` 契约禁止六个领域互相 import，而 teaching 也要认识 `Role`。
与 `jianti_adapters.db.enums.MembershipRole` 的关系（少一个 `platform_admin`）由 `tests/unit/test_role_enum_sync.py` 锁死。

**4. `PLATFORM_TENANT_ID`** 同时写死在迁移 `0003_platform_tenant`（迁移是冻结快照，不 import 常量），两边靠
`tests/unit/test_integrity.py::test_platform_tenant_id_matches_migration_literal` 同步，改之前先看那条测试。

## 当前落地范围

02 建立、随后各阶段只在 `errors.py`、`config.py` 上增量：05 加认证相关配置与错误，06 加错误信封所需的全部基类与约 30 个类，
07 加模型/配额错误，08 加识题与队列错误，10~13 各追加若干（详见各阶段文档文末执行记录）。
没有遗留的骨架或占位模块。

## 相关文档

`docs/rebuild/02`（包拆分）、`04`（时间戳审计）、`06` §1.4（错误模型与 14 条旧错误对照表）。
