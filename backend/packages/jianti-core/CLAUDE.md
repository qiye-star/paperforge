# jianti-core

**最底层，不依赖任何其他 jianti 包。** 只放跨领域共用的基础设施级定义。

> 当前状态：骨架。实施见 [`docs/rebuild/02`](../../../docs/rebuild/02-仓库骨架与包解耦.md)。

## 内容

```
src/jianti_core/
├─ config.py    pydantic-settings，读环境变量（所有变量必须在 deploy/.env.example 里声明）
├─ errors.py    领域异常基类与错误码枚举
├─ ids.py       ID 生成
├─ time.py      全系统唯一时间源
└─ types.py     跨领域共用的值对象
```

## 放什么 / 不放什么

| 放 | 不放 |
|---|---|
| 配置读取 | 任何业务规则 |
| 异常类型与错误码 | 任何 IO |
| 时间与 ID 生成 | 数据库模型 |
| 跨领域值对象 | 只有单个领域用的类型（放对应 domain） |

## 两个关键约定

**1. `time.now()` 是全系统唯一时间源**

```python
def now() -> datetime:
    return datetime.now(timezone.utc)   # 必须带 tzinfo
```

其他地方调用 `datetime.now()` 由 ruff 的 `flake8-banned-api` 拦截。原因见 `docs/rebuild/04` 的「时间戳整体审计」——旧系统用 ISO 字符串做字典序比较，改 `timestamptz` 时必须成组改，漏一处就静默出错。

**2. `errors.py` 是错误码的唯一定义处**

每个异常带 `code` / `status` / `retryable`。前端只认 `code`，不认文案。旧系统 14 条错误行为的对照表在 `docs/rebuild/06` 第 1.4 节。

## 依赖

允许：`pydantic`, `pydantic-settings`
禁止：其他 jianti 包、`sqlalchemy`、`httpx`、`fastapi`、`minio`、`arq`
