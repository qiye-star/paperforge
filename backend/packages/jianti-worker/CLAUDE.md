# jianti-worker

**arq 后台任务进程。** 与 API 进程完全独立。

> 当前状态：arq 任务队列（本文件主体描述的租约状态机）仍是骨架，08 未开始。
> `admin_cli.py`（`jianti-admin` 命令的唯一入口）已随 04/05/06/07 逐阶段长出
> `repair`/`seed-demo`/`gc-objects`/`reprice` 四个子命令——这个文件跟 arq 任务
> 队列无关，只是恰好也放在这个包里（`pyproject.toml` 的 `[project.scripts]`）。
> 实施见 [`docs/rebuild/08`](../../../docs/rebuild/08-异步任务与识题管道.md)。

## 结构

```
src/jianti_worker/
├─ admin_cli.py  jianti-admin 入口：repair（04）/seed-demo（05）/gc-objects（06）/
│                reprice（07）四个子命令，实现体都在 jianti_adapters.admin.*
├─ settings.py   arq WorkerSettings（骨架，08 落地）
└─ tasks/        识题 / AI 批改任务（骨架，08 落地）
   ├─ extraction.py   识题
   └─ grading.py      AI 批改（复用同一套租约状态机）
```

## 最重要的一条规则

**worker 绝对不能通过 HTTP 调用本系统自己的 API。**

旧系统就是这么干的——`lib/extraction-queue.ts:434-508` 通过 `await import("../app/api/extract/route")` 直接调用路由处理器并伪造认证头，把 HTTP 层当内部函数调用 ABI 用。这导致 worker 和 API 永远无法分离。

正确形态：

```
HTTP 路由                        arq 任务
POST /documents/{id}/queue   extract_document(job_id)
      │                            │
      └────────────┬───────────────┘
                   ▼
    jianti_domains/ingestion/service.py
    （组装请求 / 流式解析落库 / 终态对账）
```

两者都只是服务函数的调用方，互不调用。code review 时检查 worker 里有没有出现指向自身 API 的 HTTP 客户端。

## 租约状态机

设计沿用旧系统（它是对的），只是换了驱动方式：

| 常量 | 值 |
|---|---|
| 租约 | 90 秒 |
| 心跳 | 25 秒 |
| 最大尝试 | 8 次 |
| 退避 | `[5,15,30,60,120,300,600,900]` 秒 + 抖动 |
| 熔断阈值 | 连续 3 次失败暂停该租户 |
| 默认并发 | 2（范围 1~100，按租户在数据库层限流） |

**每个写事务内都要重新校验租约**，否则僵尸 worker 会写入脏数据。调用点：每题落库、写进度、整卷结果落库、终态对账、心跳本身。

领取任务用 `SELECT ... FOR UPDATE SKIP LOCKED`（替代 SQLite 的 `BEGIN IMMEDIATE`）。

## 优雅退出

`deploy/docker-compose.yml` 给了 `stop_grace_period: 120s`，这里要配套**主动释放租约**——否则重启后任务要卡满 90 秒才被接管。

## 进度推送

worker 通过 **Redis pub/sub** 发布事件，API 进程订阅后转成 SSE。不能用进程内事件总线，两者不是同一个进程。
