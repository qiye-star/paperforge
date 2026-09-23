"""FastAPI 应用装配。

``root_path="/api"``：nginx 用 ``proxy_pass http://api:8080;``（无尾斜杠）把
`/api/*` 原样转发进来。FastAPI.__call__ 把 root_path 写进 ASGI scope，
Starlette 的 ``get_route_path()`` 在匹配前按 scope["root_path"] 剥掉它
（starlette/_utils.py）。关键性质是**宽容而非改写**：path 不以 /api 开头时
原样返回，所以容器内 healthcheck 直连 http://localhost:8080/healthz、
本地 `make api` 的 http://localhost:8000/healthz 都照样命中同一个路由。

由此有一条硬规则：**任何路由的 path 都不许以 /api 开头**，否则会被当成
前缀剥掉、变得不可达。

路由分组、依赖注入、错误映射见 docs/rebuild/06。所有路由从 ``jianti_api.routers.ALL_ROUTERS``
循环装配——新增一个资源分组只需要在那里加一行，这个文件不再需要改动。
"""

from fastapi import FastAPI

from jianti_api.errors import install_error_handlers
from jianti_api.middleware import RequestContextMiddleware
from jianti_api.routers import ALL_ROUTERS
from jianti_core.config import settings
from jianti_core.logging import configure_logging

configure_logging(settings.log_level)

app = FastAPI(title="拣题 API", version="0.1.0", root_path="/api")

# 顺序要紧：RequestContextMiddleware 必须包住 ExceptionMiddleware（错误处理器注册在其上），
# 否则它捕获不到裸异常，也补不上 X-Request-Id——见 jianti_api.middleware 模块文档字符串。
app.add_middleware(RequestContextMiddleware)
install_error_handlers(app)

for _router in ALL_ROUTERS:
    app.include_router(_router)
