# backend/tests/

> 当前状态：骨架。测试翻译清单见 [`docs/rebuild/15`](../../docs/rebuild/15-质量保障与上线.md) 第 1.2 节。

## 分层

| 目录 | 依赖 | 数量级 | 跑多久 |
|---|---|---|---|
| `unit/` | **无 IO**，用假 Port | 数百 | 秒级 |
| `integration/` | PostgreSQL + MinIO（testcontainers） | 数十 | 分钟级 |
| `api/` | httpx ASGI，无网络 | 数十 | 秒级 |

**`unit/` 必须断网可跑。** 这是 `jianti-domains` 零基础设施依赖换来的收益，别破坏它。

## 旧测试是规格说明

旧系统留下 **36 个 `tests/*.test.mjs`**，覆盖了纯逻辑的绝大部分。它们是这次重构最值钱的资产。

翻译原则：

- **先翻译测试，再写实现**
- 断言的**具体数值必须一致**：退避序列、重叠阈值 `0.72`、审校线 `75`、默认并发 `2`、租约 `90s`、心跳 `25s`、最大尝试 `8`
- 中文错误消息的断言改为**断言错误码**
- 用旧测试里的真实输入数据做 fixture，不要自己编

旧测试大多用内存 SQLite 起一个最小 schema，只建被测模块需要的那几张表——**这个模式保留**，不要每个单测都拉 PostgreSQL。

## 必须存在的测试

| 测试 | 验证什么 |
|---|---|
| `test_invariants.py` | 三个领域不变量触发器 |
| `test_integrity.py` | reviewReady 判定（缺页/跳号/非法题号/零题目） |
| `test_lease.py` | 僵尸 worker 无法写入；过期租约被回收 |
| `test_claim_concurrency.py` | 5 个 worker 并发领取无重复 |
| `test_variation_hash.py` | **黄金测试**，期望值由旧 JS 实现产出，逐字节一致 |
| `test_tenant_coverage.py` | 遍历全部表，除白名单外均有 `tenant_id` |
| `test_policy.py` | 覆盖 `docs/rebuild/01` 权限矩阵每一格 |

## 覆盖率目标

`jianti_domains` 不低于 85%。adapters 与 api 靠集成与契约测试覆盖，不强求行覆盖率。
