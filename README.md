# 卷匠（拣题）· 教师题库与作业平台

把散落在 PDF 试卷里的题目变成可检索、可复用、可组卷的题库，并把作业下发、作答、批改串成闭环的**多角色在线平台**。
产品名「卷匠」，代码与部署里沿用内部名「拣题」（jianti）。

```
上传 PDF → 双路识题（文字层解析 + 多模态模型）交叉校验 → 对照原卷审核入库
        → 题库检索 / 变式生成 → 组卷打印 → 布置作业 → 学生作答 → 批改与错题本
```

## 角色

| 角色 | 应用 | 做什么 |
|---|---|---|
| 教师 | 教师端 `/` | 传卷识题、审核入库、题库与变式、组卷打印、模型配置与用量、班级与作业、批改 |
| 学生 | 学生端 `/student/` | 收作业、在线作答或拍照上传、看批改与解析、错题本、自主练习 |
| 学校管理员 | 管理后台 `/admin/` | 本校教师、班级、学生名单、校本题库、报表（14 阶段，未完成） |
| 平台运营 | 管理后台 `/admin/`（运营池） | 租户、模型池与配额、计量账单、内容审核（14 阶段，未完成） |

## 技术栈

- 后端：Python 3.12、FastAPI（异步）、SQLAlchemy 2 + Alembic、PostgreSQL、Redis + arq 任务队列、MinIO（S3）；uv workspace
- 前端：React + Vite + TypeScript，三个 SPA + 三个共享包；pnpm workspace；vitest
- 认证：Casdoor（OIDC），业务用户池与运营池是两个隔离的 organization
- 模型：OpenAI Chat Completions / Responses / Anthropic Messages 三种协议，平台统一供给或教师自带 Key
- 部署：Docker Compose 单机；生产用 Caddy 自动 HTTPS

## 架构

```
            Casdoor（业务池 jianti-biz ⟂ 运营池 jianti-ops）
                          │ OIDC
      ┌───────────┬───────┴───────┬───────────┐
   教师端 SPA   学生端 SPA     管理后台 SPA     │
      └───────────┴───────┬───────┴───────────┘
                          │ HTTPS · JSON + SSE   （nginx 分发 /  /student  /admin  /api）
                 ┌────────▼─────────┐
                 │  FastAPI（api）   │  api ─ adapters ─ domains ─ core
                 └───┬─────┬─────┬──┘
           PostgreSQL   Redis    MinIO
                         │
              arq worker（识题）· grading-worker（批改）
```

后端分层与前端依赖方向由 import-linter / eslint-plugin-boundaries 强制，见 [`CLAUDE.md`](CLAUDE.md)。

## 快速开始（开发）

前置：Git Bash（Windows 必须）、Python 3.12 + [uv](https://docs.astral.sh/uv/)、Node 22 + pnpm 11、Docker、
以及可用的 PostgreSQL、MinIO、Casdoor 实例（本机开发复用宿主实例，见 [`deploy/README.md`](deploy/README.md)）。

```bash
make install                 # 安装后端与前端依赖
cp deploy/.env.example deploy/.env   # 按注释填写；首次启动前的手动步骤见 deploy/CLAUDE.md

cd backend && uv run alembic upgrade head && cd ..   # 建表
make api                     # 后端 :8000
make worker                  # 识题 worker
make web                     # 教师端 :5173

make lint && make test       # 质量检查
```

也可以整栈容器化：`cd deploy && docker compose up -d --build`，浏览器访问 `http://localhost`。

## 生产部署

单机 Docker Compose + Caddy，三个域名（应用 / Casdoor / S3），见 [`docs/deploy/生产部署.md`](docs/deploy/生产部署.md)。

## 目录

```
backend/     jianti-core / -domains / -adapters / -api / -worker 五个包，alembic 迁移，测试
frontend/    apps/{teacher,student,admin} + packages/{ui,api-client,domain}
deploy/      compose（开发 + 生产叠加层）、Dockerfile、nginx、Caddy、运维脚本
docs/        rebuild/ 重构文档  plan/ 阶段实施计划  deploy/ 部署手册  legacy/ 旧系统归档
Makefile     根入口（install / lint / test / api / worker / web / contract）
```

## 文档

| 文档 | 内容 |
|---|---|
| [`docs/rebuild/00-ROADMAP.md`](docs/rebuild/00-ROADMAP.md) | 总纲：决策表、阶段与验收门、风险登记册、术语 |
| `docs/rebuild/01`～`16` | 各阶段实施手册（产品定义、数据模型、认证、识题管道、各端功能……） |
| [`docs/plan/`](docs/plan) | 09b～13c 的实施计划与执行账本 |
| [`docs/deploy/生产部署.md`](docs/deploy/生产部署.md) | 生产部署与运维 |
| [`docs/legacy/`](docs/legacy/README.md) | 旧 Next.js 单机版的归档与恢复方法 |
| [`CLAUDE.md`](CLAUDE.md) | 给 AI 编码助手与新成员的工程指南 |

## 进度

02～13c 已完成（教师端 MVP 与学生端作业闭环可用）；14（B 端运营与学校管理）与 15（质量保障与上线）待做。
