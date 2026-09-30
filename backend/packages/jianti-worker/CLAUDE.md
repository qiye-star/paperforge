# jianti-worker

**arq 后台任务进程。** 与 API 进程完全独立。

> **当前状态：08（异步任务与识题管道）已执行。** 本文件主体描述的租约状态机
> 已落地：`settings.py` 把 `lifecycle`/`tasks.dispatch`/`tasks.extraction` 三个模块
> 装配成可用 `uv run arq jianti_worker.settings.WorkerSettings` 启动的真实 arq 进程；
> `deploy/api.Dockerfile` 的 `worker` target + `deploy/docker-compose.yml` 的 `worker`
> 服务已接入。`admin_cli.py`（`jianti-admin` 命令的唯一入口）已随 04/05/06/07 逐阶段
> 长出 `repair`/`seed-demo`/`gc-objects`/`reprice` 四个子命令——这个文件跟 arq 任务
> 队列无关，只是恰好也放在这个包里（`pyproject.toml` 的 `[project.scripts]`）。
> AI 批改任务（`grading`）在 13 阶段落地，见下文「结构」段末。实施见
> [`docs/rebuild/08`](../../../docs/rebuild/08-异步任务与识题管道.md)文末执行记录。
>
> 10d（`docs/rebuild/10d`）：`tasks/extraction.py` 在识题流收到 `done` 之后、`reconcile_document` 之前调用
> `classify_document`（学科判定 + 标签分类，计量用途 `tagging`），失败只记日志不影响识题结果（租约丢失/取消照常上抛）；
> `admin_cli.py` 新增 `seed-tag-catalog`。

> 14（`docs/rebuild/14` 执行记录）：`admin_cli.py` 新增 `purge-tenants`（软删除满 90 天的租户，默认演练，`--apply` 必须配 `--yes`）与 `seed-paper-presets`（组卷预设 v1 播种）；
> `extract_document`、`grade_submission` 在领租约之前调用 `jianti_adapters.platform.tenant_guard`，租户停用 / 软删时直接返回 `"tenant_disabled"`（不领租约、不调模型、任务行留在队列）。

## 结构

```
src/jianti_worker/
├─ admin_cli.py  jianti-admin 入口：repair（04）/seed-demo（05）/gc-objects（06）/
│                reprice（07）等子命令（另有 seed-tag-catalog、backfill-*、purge-tenants、
│                seed-paper-presets），实现体都在 jianti_adapters.admin.*
├─ settings.py   arq WorkerSettings：把下面三个模块的产出装配成真实 worker 进程（08）
├─ lifecycle.py  on_startup / on_job_start / on_job_end / on_shutdown（08）——
│                on_shutdown 是优雅退出主动释放租约的落点
├─ heartbeat.py  租约心跳（08）
└─ tasks/
   ├─ dispatch.py    dispatch_tick：arq cron，1Hz，回收过期租约/暂停租户/
   │                 retry_wait 到点提升为 queued（08）——绝不领取租约、绝不动正在跑的任务
   └─ extraction.py  extract_document：整个识题管道的装配根，自己领取租约、
                      跑 jianti_domains.ingestion.service 三个纯函数、心跳、终态（08）
```

13（docs/plan/13 Task 6c）：批改 worker 是**另一个进程**（compose `grading-worker`）——`grading_settings.py::GradingWorkerSettings`
（队列 `jianti:grade`）+ `tasks/grading.py::grade_submission`（逐题落分，失败走 `record_grading_failure`，`max_attempts` 恒为
`GRADING_MAX_ATTEMPTS = 5`）+ `tasks/grading_dispatch.py::grading_dispatch_tick`（cron 名不能与 `dispatch_tick` 相同）。
`lifecycle`/`heartbeat` 两个模块两边共用：批改注入 `ActiveLease(release=…)` 与 `LeaseHeartbeat(renew=…)`。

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

`deploy/docker-compose.yml` 给了 `stop_grace_period: 120s`，配套 `lifecycle.py::on_shutdown`
**主动释放租约**——否则重启后任务要卡满 90 秒才被接管。`stop_grace_period` 必须严格大于
`WorkerSettings.job_completion_wait`（100 秒），否则 arq 自己的 SIGTERM 收尾窗口还没走完，
compose 就先发了 SIGKILL，`on_shutdown` 根本来不及跑。

## 进度推送

worker 通过 **Redis pub/sub** 发布事件，API 进程订阅后转成 SSE。不能用进程内事件总线，两者不是同一个进程。
