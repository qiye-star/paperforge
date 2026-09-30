# jianti-worker

## 职责

**arq 后台任务进程，与 API 进程完全独立。** 有两个 worker 进程（同一镜像、不同 `command`）：

- 识题 worker：`WorkerSettings`，队列 `jianti:extract`，任务 `extract_document`，cron `dispatch_tick`
- 批改 worker：`GradingWorkerSettings`，队列 `jianti:grade`，任务 `grade_submission`，cron `grading_dispatch_tick`（13 阶段起，compose 服务 `grading-worker`）

租户停用 / 软删时两个任务在领租约之前调 `jianti_adapters.platform.tenant_guard` 直接返回 `"tenant_disabled"`（不领租约、不调模型、任务行留在队列）。

另外，`admin_cli.py` 是 `jianti-admin` 命令的唯一入口（`pyproject.toml` 的 `[project.scripts]`），与 arq 队列无关，只是恰好放在这个包里。

## 目录

```
src/jianti_worker/
├─ admin_cli.py        jianti-admin 入口：repair / seed-demo / seed-tag-catalog / reclassify / gc-objects / reprice /
│                      backfill-creator / backfill-fingerprints / backfill-merge / purge-tenants（软删满 90 天的租户，默认演练，`--apply` 必须配 `--yes`）/
│                      seed-paper-presets（组卷预设 v1 播种）（实现体都在 jianti_adapters.admin.*）
├─ settings.py         识题 WorkerSettings：装配 lifecycle + tasks.dispatch + tasks.extraction
├─ grading_settings.py 批改 GradingWorkerSettings：装配 tasks.grading + tasks.grading_dispatch
├─ lifecycle.py        on_startup / on_job_start / on_job_end / on_shutdown（两个 worker 共用；on_shutdown 优雅退出时主动释放租约）
├─ heartbeat.py        租约心跳（共用：识题 / 批改各注入 renew 回调）
└─ tasks/
   ├─ dispatch.py          dispatch_tick：arq cron，1Hz，回收过期租约 / 暂停租户 / retry_wait 到点提升为 queued——绝不领取租约、绝不动正在跑的任务
   ├─ extraction.py        extract_document：识题管道装配根，自己领取租约、跑 jianti_domains.ingestion.service 三个纯函数、心跳、终态；
   │                       识题流 done 之后、reconcile_document 之前跑 classify_document（学科判定 + 标签分类，用途 tagging，失败只记日志）
   ├─ grading.py           grade_submission：逐题落分，失败走 record_grading_failure，max_attempts 恒为 GRADING_MAX_ATTEMPTS = 5
   └─ grading_dispatch.py  grading_dispatch_tick：批改侧调度环（cron 名必须与 dispatch_tick 不同——arq 的 cron 唯一 id 是 "{name}:{ms}"）
```

## 常用命令

```bash
cd backend
uv run arq jianti_worker.settings.WorkerSettings                  # 识题 worker
uv run arq jianti_worker.grading_settings.GradingWorkerSettings   # 批改 worker
uv run jianti-admin --help
uv run pytest tests/unit/test_worker_settings.py tests/unit/test_grading_worker_settings.py \
              tests/unit/test_worker_lifecycle.py tests/unit/test_heartbeat.py -q
uv run pytest tests/integration -q   # test_extract_document_task / test_grade_submission_task / test_dispatch / test_grading_dispatch / test_lease …，需要 PostgreSQL
```

容器：`deploy/api.Dockerfile` 拆 `api` / `worker` 两个 target，`deploy/docker-compose.yml` 有 `worker` 与 `grading-worker` 两个服务。

## 边界与约束

### 最重要的一条规则

**worker 绝对不能通过 HTTP 调用本系统自己的 API。** 旧系统就是这么干的——直接调用路由处理器并伪造认证头，把 HTTP 层当内部函数调用 ABI 用，
导致 worker 和 API 永远无法分离。正确形态：

```
HTTP 路由                        arq 任务
POST /documents/{id}/queue   extract_document(job_id)
      │                            │
      └────────────┬───────────────┘
                   ▼
    jianti_domains/ingestion/service.py
    （组装请求 / 流式解析落库 / 终态对账）
```

两者都只是服务函数的调用方，互不调用。code review 时检查 worker 里有没有出现指向自身 API 的 HTTP 客户端。批改同理（`jianti_domains.teaching.grading`）。

### 租约状态机

| 常量 | 值 |
|---|---|
| 租约 | 90 秒 |
| 心跳 | 25 秒 |
| 最大尝试（识题） | 8 次 |
| 最大尝试（批改） | 5 次 |
| 退避 | `[5,15,30,60,120,300,600,900]` 秒 + 抖动 |
| 熔断阈值 | 连续 3 次失败暂停该租户 |
| 默认并发 | 2（范围 1~100，按租户在数据库层限流） |

**每个写事务内都要重新校验租约**，否则僵尸 worker 会写入脏数据。调用点：每题落库、写进度、整卷结果落库、终态对账、心跳本身。
领取任务用 `SELECT ... FOR UPDATE SKIP LOCKED`。批改队列是**另一套表专属 SQL**（`grading_lease.py`/`grading_maintenance.py`），
`retry_jobs=False` 让重试只归 `grading_runs` 自己的状态机；一个 arq Worker 只消费一个队列，所以必须两个进程。

### arq 配置注意

- `keep_result=0` 要写到每个 `functions` / `cron_jobs` 条目和类默认值上
- `poll_delay` 必须 ≤ 0.5，否则 1 秒一跳的 cron 会漏拍
- cron 用 `unique=True`：job id = `{name}:{next_run_ms}`，多副本天然只执行一次；`dispatch_tick` 内另有 `SET NX PX` 锁，两把锁防的场景不同，不冗余
- `WorkerSettings` 类体里每个属性名必须原样匹配 arq `Worker.__init__` 形参名；模块级函数直接赋进类体，不要包 `staticmethod`
- 批改 worker 的健康检查 key 由 arq 按 `queue_name` 派生（`jianti:grade:health-check`），与识题 worker 不冲突

### 优雅退出

`docker-compose.yml` 给了 `stop_grace_period: 120s`，配套 `lifecycle.py::on_shutdown` **主动释放租约**——否则重启后任务要卡满 90 秒才被接管。
`stop_grace_period` 必须严格大于 `job_completion_wait`（100 秒），否则 arq 的 SIGTERM 收尾窗口还没走完 compose 就先发了 SIGKILL，`on_shutdown` 来不及跑。

### 进度推送

worker 通过 **Redis pub/sub** 发布事件，API 进程订阅后转成 SSE。不能用进程内事件总线，两者不是同一个进程。

## 当前落地范围

识题 worker（08、08b、10d）、批改 worker（13）、`jianti-admin` 九个子命令均已落地。批改模型配置解析时传布置老师作为 `personal_fallback_owner_id`
（全校默认 → 布置老师个人配置 → 平台池）。作业交后重练（13c）不需要新 worker——判题走自主练习同一路径。

## 相关文档

`docs/rebuild/08`（异步任务与识题管道，执行记录在文末）、`08b`、`10d`；`docs/plan/13`（批改 worker，R5/R6/R20）。
