# syntax=docker/dockerfile:1
#
# 构建上下文是仓库根（backend/ frontend/ deploy/ 共用一份 .dockerignore），
# 所以本文件里的路径都以仓库根为基准，不是以 deploy/ 为基准：
#   docker build -f deploy/api.Dockerfile .

FROM ghcr.io/astral-sh/uv:0.12.5 AS uv

FROM python:3.12-slim AS base
COPY --from=uv /uv /uvx /usr/local/bin/
ENV UV_PROJECT_ENVIRONMENT=/opt/venv \
    UV_PYTHON_DOWNLOADS=never \
    UV_LINK_MODE=copy \
    UV_COMPILE_BYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    PATH="/opt/venv/bin:$PATH"
# 不设 PYTHONUTF8：那是 Windows 开发机的必需品（默认 cp936/GBK 读中文
# docstring 会崩），python:3.12-slim 镜像自带 LANG=C.UTF-8，容器里本来
# 就是 UTF-8，设了也不会错但纯属误导人的噪音。

# ── 依赖层（改源码不失效这一层） ──────────────────
# uv sync 在虚拟 workspace 根解析成员，需要根 pyproject.toml + uv.lock
# 以及每个成员自己的 pyproject.toml（此时还不需要 src/，靠 uv 的
# --no-install-workspace 跳过“把 5 个成员包本身装进去”这一步，只装依赖）。
WORKDIR /app/backend
COPY backend/pyproject.toml backend/uv.lock backend/.python-version ./
COPY backend/packages/jianti-core/pyproject.toml packages/jianti-core/
COPY backend/packages/jianti-domains/pyproject.toml packages/jianti-domains/
COPY backend/packages/jianti-adapters/pyproject.toml packages/jianti-adapters/
COPY backend/packages/jianti-api/pyproject.toml packages/jianti-api/
COPY backend/packages/jianti-worker/pyproject.toml packages/jianti-worker/
RUN --mount=type=cache,target=/root/.cache/uv \
    uv sync --frozen --no-dev --all-packages --no-install-workspace

# ── 源码层 ────────────────────────────────────
COPY backend/packages/jianti-core/src packages/jianti-core/src
COPY backend/packages/jianti-domains/src packages/jianti-domains/src
COPY backend/packages/jianti-adapters/src packages/jianti-adapters/src
COPY backend/packages/jianti-api/src packages/jianti-api/src
COPY backend/packages/jianti-worker/src packages/jianti-worker/src
RUN --mount=type=cache,target=/root/.cache/uv \
    uv sync --frozen --no-dev --all-packages

# Alembic 配置与迁移文件（docs/rebuild/04）。deploy/scripts/reset-data.sh 靠
# `docker compose run --rm api alembic upgrade head` 建库/迁移，容器 WORKDIR
# 是 /app/backend，所以这两行落地后正好是 /app/backend/alembic.ini 和
# /app/backend/alembic/——reset-data.sh 检测 backend/alembic.ini 是否存在
# 的那个守卫从此之后就会转真，脚本本身不需要改。
COPY backend/alembic.ini ./
COPY backend/alembic alembic

# ── 非 root 运行 ──────────────────────────────
RUN useradd --create-home --uid 1000 jianti && chown -R jianti:jianti /opt/venv /app
USER jianti

# ── 三个 leaf：api 与 worker 共用以上全部依赖/源码层 ──────
# （docs/rebuild/08）本镜像本来就同时装好了 jianti-api 与 jianti-worker 两个包
# （`--all-packages` + 两份 src 都拷了），api/worker 只是 HEALTHCHECK 与 CMD 不同
# ——worker 不对外提供 HTTP 面，复用 api 的 `curl /healthz:8080` 健康检查会让它
# 永久 unhealthy，因此拆成两个 leaf stage 而不是共用一个 CMD。
FROM base AS runtime

# 题图栅格化（jianti_adapters/bank/diagram_raster.py，D2：resvg-py）靠系统字体渲染中文，
# resvg 不带任何内置字体——不装中文字体的话中文题图会渲染成方块/缺字。
# 只有 api 进程真正需要这个包，两个调用点都在 HTTP 请求路径里、worker 没有任何代码 import 它：
# `jianti_api/variation_schemas.py::_render_preview` 给 GET /variation-runs/... 的候选题渲染
# base64 预览图（读路径，渲染失败只是没有预览，不 500）；`jianti_adapters/bank/
# variation_service.py::_render_diagram` 在采用候选时把它写进对象存储、成为被采用题目自己的
# 题图（写路径，是这道题从此以后的正式资产，不是预览）。装在共用的 runtime 层而不是只装进 api
# 这一个 leaf stage，是因为 api 与 worker 本来就共用同一个 runtime 层——分别在两个 leaf stage
# 里各装一遍不会更省，反而多一份要保持同步的 apt 列表。
# apt-get 需要 root：`base` 阶段末尾已经切到非 root 的 jianti，这里临时切回 root 装完包
# 再切回去，两个 leaf stage 最终仍以 jianti 运行。
USER root
RUN apt-get update \
    && apt-get install -y --no-install-recommends fonts-wqy-microhei \
    && rm -rf /var/lib/apt/lists/*
USER jianti

FROM runtime AS api
EXPOSE 8080

HEALTHCHECK --interval=5s --timeout=3s --retries=10 --start-period=5s \
    CMD python -c "import urllib.request,sys; sys.exit(0 if urllib.request.urlopen('http://localhost:8080/healthz').status==200 else 1)"

# --proxy-headers + --forwarded-allow-ips=*：请求经 nginx（docker 网段）转发进来，
#   uvicorn 默认只信任 127.0.0.1，不放开的话 request.url 的 scheme/host 会是错的。
#   本容器不对宿主发布端口，只有 nginx 能连到它，* 在这个拓扑下是安全的。
# --timeout-graceful-shutdown 30：/healthz/stream 这类长连接下，uvicorn 默认无限
#   等待连接关闭，compose down 会一直卡到 SIGKILL。
CMD ["uvicorn", "jianti_api.main:app", \
     "--host", "0.0.0.0", "--port", "8080", \
     "--proxy-headers", "--forwarded-allow-ips", "*", \
     "--timeout-graceful-shutdown", "30"]

FROM runtime AS worker

# arq 自带的健康检查靠 worker 主循环定期写一个 sentinel 值到 Redis
# （`Worker.health_check_key`），`--check` 只是读一次这个值判断新不新鲜——
# 不发 HTTP 请求，worker 没有 HTTP 面这件事对它无影响。
HEALTHCHECK --interval=10s --timeout=5s --retries=3 --start-period=15s \
    CMD ["arq", "--check", "jianti_worker.settings.WorkerSettings"]

CMD ["arq", "jianti_worker.settings.WorkerSettings"]
