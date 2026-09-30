# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## 项目

拣题（内部名）/ 卷匠（产品名）—— 面向学校与教师的**多角色在线平台**：教师上传 PDF 试卷 → 多模态模型
与确定性 PDF 解析双路识题、交叉校验 → 对照原卷审核入库 → 题库检索与变式生成 → 组卷打印 → 布置作业、
批改；学生在线作答、看批改、错题本与自主练习；平台运营与学校管理员在管理后台管租户、模型与报表。

技术栈：FastAPI（异步）+ SQLAlchemy/PostgreSQL + Redis/arq 队列 + MinIO 对象存储 + 三个 React SPA
（教师端 / 学生端 / 管理后台）+ Casdoor（OIDC，业务池与运营池双 organization）+ Docker Compose 单机部署。

> 品牌：产品名「卷匠」用于三个端的界面；后端与部署文件里的「拣题」是内部名，不改（决策 44）。

## 仓库布局

```
backend/     Python，uv workspace，5 个包（见下「架构」）；alembic/ 迁移，tests/，scripts/
frontend/    pnpm workspace：apps/{teacher,student,admin} + packages/{ui,api-client,domain}；tools/
deploy/      Docker Compose（开发 + 生产叠加层）、Dockerfile、nginx、Caddy、运维脚本
docs/
  rebuild/   重构文档（权威）：00-ROADMAP.md 总纲 + 01～16 阶段实施手册
  plan/      各阶段的实施计划与执行账本（09b～14）
  deploy/    生产部署手册
  legacy/    旧 Next.js 系统的归档文档（见文末「旧系统」）
  pdf_test/  真实题库回归样本（武汉外国语小升初真题，见 rebuild/16）
Makefile     根入口，必须在 Git Bash 中运行
.worktrees/  并行开发的 git worktree（已 gitignore）
```

各子目录有自己的 `CLAUDE.md`（`backend/`、`frontend/`、`deploy/`、`backend/tests/`、`frontend/apps/*`、
`frontend/packages/*` 等），说明该包的职责与边界，**进到某个目录工作前先读它**。

## 动手前

先读 [`docs/rebuild/00-ROADMAP.md`](docs/rebuild/00-ROADMAP.md)：52 条已拍板的决策（第二节）、阶段依赖与
验收门（第三、四节）、风险登记册（第五节）、术语表都在那里。

## 常用命令

根 `Makefile` 是入口（**必须在 Git Bash 里跑**，PowerShell/cmd 下 make 会静默退回 cmd.exe）：

```bash
make install         # cd backend && uv sync --all-packages；cd frontend && pnpm install
make lint            # lint-be + lint-fe
make lint-be         # ruff check . + mypy packages/*/src + lint-imports（分层/领域隔离契约）
make lint-fe         # 在 frontend/ 根上跑一次 pnpm lint（eslint-plugin-boundaries 依赖 cwd，别 per-package 跑）
make test            # = test-be：cd backend && uv run pytest -q
make api             # uvicorn jianti_api.main:app --reload --port 8000
make worker          # arq jianti_worker.settings.WorkerSettings（识题 worker）
make web             # 教师端 dev server（@jianti/teacher，:5173）
make contract        # 后端导出 openapi.json → 前端生成 TS 类型 → tsc 校验
make contract-check  # contract 之后 git diff --exit-code，契约漂移门
```

Makefile 没有的入口，直接用底层命令：

```bash
# 后端
cd backend && uv run pytest tests/unit -q                      # 单测，必须断网可跑
cd backend && uv run pytest tests/path/test_x.py::test_name    # 单个用例
cd backend && uv run alembic upgrade head                      # 迁移（当前头 0022）
cd backend && uv run arq jianti_worker.grading_settings.GradingWorkerSettings   # 批改 worker
cd backend && uv run jianti-admin --help                       # 运维 CLI：repair / seed-demo / gc-objects /
                                                               #   reprice / seed-tag-catalog / backfill-* 等

# 前端（在 frontend/ 下）
pnpm test                                    # pnpm -r test（vitest）
pnpm --filter @jianti/student dev            # 学生端 :5174（/student/）
pnpm --filter @jianti/admin dev              # 管理后台 :5175（/admin/）
pnpm -r build                                # 三个 app 的生产构建

# 容器 / 部署（在 deploy/ 下，详见 deploy/CLAUDE.md）
docker compose up -d --build                 # 开发栈：redis + api + worker + grading-worker + web(:80)
./scripts/healthcheck.sh                     # 自动化验收
./scripts/reset-data.sh                      # 重置开发数据（需输入 RESET）
```

不要为了让某条命令过而放宽 lint 配置；Windows 下 `mypy` / `lint-imports` 需要 `PYTHONUTF8=1`（Makefile 已带）。

## 架构

### 后端：uv workspace 五个包，依赖方向由 import-linter 强制

```
jianti_api | jianti_worker      HTTP 路由 / arq 任务：只做编排，业务逻辑不写在这里
        ↓
jianti_adapters                 SQLAlchemy 模型与仓储、MinIO、模型网关、Casdoor/JWT、队列实现
        ↓
jianti_domains                  纯业务逻辑，零 IO：identity / ingestion / bank / papers / teaching / billing
        ↓
jianti_core                     配置、错误类、时间、ID 等最底层公共件
```

契约在 `backend/setup.cfg`（`[importlinter:*]`），`make lint-be` 校验：

- **分层**：只能向下依赖；`api` 与 `worker` 互不依赖。
- **领域互相独立**：六个领域包之间不得互相 import（跨领域共用的东西放在 `jianti_domains` 顶层，如
  `enums.py`、`taxonomy.py`、`text_compare.py`、`folder_tree.py`、`ports.py`）。
- **领域纯度**：`jianti_domains` 禁止 import `sqlalchemy`、`httpx`、`minio`、`arq`、`fastapi`、`PIL`；
  IO 通过 `ports.py` 里的 Port 接口注入，adapters 实现。
- **数据模型按领域隔离**：`jianti_adapters.db.models.*` 各领域互不 import。
- 其他 ruff 规则：时间一律用 `jianti_core.time.now()`，禁止 `datetime.now()/utcnow()`。

关键约束：

- 所有租户数据表带 `tenant_id`，鉴权由 `jianti_domains/identity/policy.py` 的 Action 集合承载（覆盖
  `docs/rebuild/01` 权限矩阵）；跨租户访问返回 404。
- 错误统一是 RFC7807 信封（`jianti_core/errors.py`）；未实现的契约占位用 `NotImplementedYetError`，
  `grep -rn NotImplementedYetError backend/packages` 就是剩余 TODO 清单（14 阶段已把 `/platform/*` 占位全部落地，目前没有剩余；以后契约先行端点仍用它）。
- 数据库不变量（题号/页码连续、`approved` 与 `needs_human_review` 互斥、失败级联等）由 PL/pgSQL 触发器
  + 应用层校验共同保证，有对应不变量测试；不要绕过。
- 识题、批改都是 arq 任务：租约（识题 90s、批改 120s）+ 心跳 + 熔断，worker 优雅退出需
  `stop_grace_period: 120s`（严格大于 `job_completion_wait`）。
- 模型 API Key 用 AES-GCM 加密存库（`MODEL_KEY_ENCRYPTION_SECRET`），接口只返回掩码。

### 前端：pnpm workspace，依赖方向由 eslint-plugin-boundaries 强制

```
apps/*  ──→  @jianti/ui  ──→  @jianti/domain
   │                              ▲
   └────→  @jianti/api-client ────┘
```

- `apps/*` 之间不得互相 import；`@jianti/domain` 是纯逻辑（含路径 A 的 PDF 文字层解析、组卷排版模型、
  作答草稿等），不得依赖 React/网络。
- `@jianti/api-client` 由 `make contract` 从后端 OpenAPI 生成类型；**改了后端契约必须跑 `make contract`**
  并提交 `frontend/packages/api-client/` 的差异。
- 视觉规范见决策 44~52（藏青主色、红圈只表示「需要老师处理」、无原生 `<select>`/`window.prompt|confirm|alert`、
  界面文案不写「AI」、只用系统字体栈、打印永远浅色），细节在 `docs/rebuild/09b/09c` 与 `frontend/packages/ui/CLAUDE.md`。
- 三个 SPA 的 `base` 是 `/`、`/student/`、`/admin/`（绝对路径带尾斜杠），与 nginx 路由表对齐。

### 部署

`deploy/docker-compose.yml`（开发：redis / api / worker / grading-worker / web）+ `docker-compose.prod.yml`
（生产叠加层：postgres / minio / casdoor / caddy）。Casdoor 不能挂路径前缀、MinIO 预签名 URL 不能经路径前缀转发，
所以生产是三个域名；开发机复用宿主 PostgreSQL 与 MinIO、Casdoor 用运维方自有实例。详见 `deploy/CLAUDE.md` 与
[`docs/deploy/生产部署.md`](docs/deploy/生产部署.md)。

## 测试约定

- 后端 `backend/tests/`：`unit/`（无 IO，用假 Port，**必须断网可跑**）、`api/`（httpx ASGI + aiosqlite
  内存库，只测只读查询路径；PG 方言专属的写路径不要放这里）、`integration/`（真实 PostgreSQL + MinIO）。
  `jianti_domains` 覆盖率目标 ≥ 85%。细则见 `backend/tests/CLAUDE.md`。
- 移植类逻辑：先翻译（旧）测试再写实现；断言具体数值必须一致（退避序列、审校线 75、默认并发 2、租约 90s、
  心跳 25s、最大尝试 8 等）；中文错误消息改断言错误码；用真实输入做 fixture。
- 变式内容哈希有**黄金测试**，期望值由旧 JS 实现产出，Python 必须逐字节一致（R3）。
- 前端用 vitest；共用组件测试用 `@jianti/ui/test-utils`，portal 挂载的组件（Select 列表、Dialog、Sheet、Toast）
  查 `document` 而不是 `mounted.container`。
- 界面改动除测试外要在浏览器里实际看过（含深色模式）；验收清单在各阶段文档，逐条运行并勾选。

## 阶段状态

阶段严格串行，前一阶段验收未过不开下一阶段（可并行的例外见 ROADMAP 第三节）。

| 状态 | 阶段 |
|---|---|
| 已完成 | 02 仓库骨架、03 基础设施、04 数据模型、05 认证与多租户、06 API 契约与存储、07 模型网关与计量、08 识题管道、08b 双路校验、09/09b/09c 前端骨架/视觉/组件动效、10/10c/10d/10e/10f 教师端导入审核链、11 题库与变式、12 组卷打印（MVP）、13 学生端作业闭环（含 13c 作业交后重练）、14 B 端运营与学校管理（平台运营与学校管理后台、邀请/可见性/公共题库/审计；运营流程已在真实栈验收，无阻塞遗留项） |
| 未开始 | 15 质量保障与上线（含 CI：仓库暂无 `.github/`，`make contract-check` 尚未接入） |
| 已提前落地 | 生产部署编排（Caddy + compose.prod，`docs/deploy/生产部署.md`），不等于 15 阶段验收通过 |

各阶段的执行记录写在对应 `docs/rebuild/NN-*.md` 文末与 `docs/plan/` 的执行账本里；各包 `CLAUDE.md` 的「当前状态」
记录该包落地了什么。

## 工作流规则

- **需求变更顺序**：先改 `docs/rebuild/00-ROADMAP.md` 的决策表 → 再改受影响的下游阶段文档 → 最后才改代码。
- 文档引用旧代码路径时，去 tag `legacy-nextjs-final` 里对照原文移植，**不要凭记忆重写**。
- 并行开发用多个子代理，各自一个 git worktree，放在 `.worktrees/<名>/`；主检出留在 `main`，
  **不要碰其他会话的未提交改动**，也不要 `git add -A` 把别人的文件带进提交。
- 提交信息用中文，格式 `type(scope): 说明`（`feat(student)`、`chore`、`fix` 等）。
- 三个最高风险仍需警惕：**Casdoor 运营池与业务池必须隔离**（JWT 强制校验 `iss` 与 `aud`，运营端点只收运营池
  token，R2）；**变式内容哈希跨语言逐字节对齐**（R3）；**时间戳全部 `timestamptz`，比较语义整体审计**（R4）。
  另：打印布局（`packages/ui/src/styles/paper-sheet.css`，不受令牌/字号约束，R5/R15）与 `04` 阶段转写的
  数据库不变量（R6）不要顺手「优化」。
- 环境变量必须先在 `deploy/.env.example` 声明，代码里禁止出现未声明的 `os.getenv`（核对方式见 `deploy/CLAUDE.md`）。
- 本机复用宿主 PostgreSQL / MinIO，凭据由用户自己提供，不要代为获取或输入。

## 旧系统

原 Next.js 单体（SQLite + Drizzle，教师本地单机版）已从工作树删除，完整保留在 git tag
**`legacy-nextjs-final`**，旧 README 与功能清单在 [`docs/legacy/`](docs/legacy/README.md)。需要对照旧实现时：
`git worktree add ../legacy legacy-nextjs-final`（或 `git show legacy-nextjs-final:<路径>`）。

代码与文档注释里出现的「旧 `lib/…`」「旧 `app/…`」「旧 `tests/*.test.mjs`」等路径，都指该 tag 里的文件，
当前工作树里不存在。新代码不得依赖旧系统，也不要为它做任何改动。
