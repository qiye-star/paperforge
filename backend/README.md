# backend

圈题（拣题）平台的 Python 后端：FastAPI + SQLAlchemy/PostgreSQL + arq（Redis）+ MinIO + Casdoor，uv workspace，5 个包
（`jianti-core` / `jianti-domains` / `jianti-adapters` / `jianti-api` / `jianti-worker`）。多租户、多角色，覆盖 PDF 识题与审核、题库与变式、
组卷打印、作业批改与错题本。

## 快速开始

需要 Python 3.12、[uv](https://docs.astral.sh/uv/)，以及运行环境（PostgreSQL、Redis、MinIO、Casdoor；见 `deploy/README.md`）。

```bash
cd backend
uv sync --all-packages
uv run alembic upgrade head
uv run uvicorn jianti_api.main:app --reload --port 8000          # API
uv run arq jianti_worker.settings.WorkerSettings                 # 识题 worker
uv run arq jianti_worker.grading_settings.GradingWorkerSettings  # 批改 worker
```

检查与测试：

```bash
uv run ruff check .
PYTHONUTF8=1 uv run mypy packages/*/src
PYTHONUTF8=1 uv run lint-imports        # 依赖方向契约
uv run pytest tests/unit -q             # 断网可跑
uv run pytest tests/api -q
```

集成测试需要宿主 PostgreSQL 与 `JIANTI_TEST_DATABASE_URL`，见 `CLAUDE.md`。

## 更多

包结构、依赖规则、全局硬规则、迁移与运维命令、各阶段落地范围：见 [`CLAUDE.md`](CLAUDE.md)，以及各包目录下的 `CLAUDE.md`。
路线图与实施手册：`../docs/rebuild/00-ROADMAP.md`。
