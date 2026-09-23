"""四个 Casdoor application 的注册表：把前端传来的 ``app`` 标识翻译成 OIDC 参数。

**为什么是四个而不是 docs/rebuild/05 §2.2 写的三个**：Casdoor 的 ``Application.Organization``
是单值字段，没有跨组织复用机制，所以管理后台同时接受学校管理员（``jianti-biz``）与平台运营
（``jianti-ops``）登录只能拆成两个应用、两个登录入口按钮。这是 03 阶段执行时发现并修正的，
``deploy/casdoor/init_data.json`` 与 ``jianti_core.config`` 都已按四个应用落地。05 文档里那句
「三个 application」是过期描述，以 03 为准。

**安全边界不在这里。** 应用拆分只是登录入口的 UX；真正防止业务池账号访问运营端点的是
``jianti_api.deps.require_ops`` 对 JWT 里 ``organization`` claim 的强校验。前端选哪个应用
发起登录，后端一概不信。
"""

from __future__ import annotations

from dataclasses import dataclass
from enum import StrEnum

from jianti_core.config import settings


class AppKey(StrEnum):
    """前端在 ``POST /auth/exchange`` 里传的 ``app`` 字段取值。白名单，不接受其他值。"""

    TEACHER = "teacher"
    STUDENT = "student"
    ADMIN = "admin"
    ADMIN_OPS = "admin-ops"


@dataclass(frozen=True, slots=True)
class CasdoorApp:
    key: AppKey
    client_id: str
    client_secret: str
    organization: str
    #: OIDC 回调路径，必须与 deploy/casdoor/init_data.json 里登记的 redirectUris 同路径。
    #: admin 与 admin-ops 共用同一个回调页——它们回调后走的是同一段前端逻辑。
    callback_path: str


def _app(key: AppKey, client_id: str, secret: str, org: str, callback: str) -> CasdoorApp:
    return CasdoorApp(
        key=key, client_id=client_id, client_secret=secret, organization=org, callback_path=callback
    )


def get_app(key: AppKey) -> CasdoorApp:
    """按需现取而不是模块级常量——``settings`` 在测试里会被 monkeypatch，缓存住会读到旧值。"""
    table = {
        AppKey.TEACHER: _app(
            AppKey.TEACHER,
            settings.casdoor_client_id_teacher,
            settings.casdoor_client_secret_teacher.get_secret_value(),
            settings.casdoor_org_biz,
            "/auth/callback",
        ),
        AppKey.STUDENT: _app(
            AppKey.STUDENT,
            settings.casdoor_client_id_student,
            settings.casdoor_client_secret_student.get_secret_value(),
            settings.casdoor_org_biz,
            "/student/auth/callback",
        ),
        AppKey.ADMIN: _app(
            AppKey.ADMIN,
            settings.casdoor_client_id_admin,
            settings.casdoor_client_secret_admin.get_secret_value(),
            settings.casdoor_org_biz,
            "/admin/auth/callback",
        ),
        AppKey.ADMIN_OPS: _app(
            AppKey.ADMIN_OPS,
            settings.casdoor_client_id_admin_ops,
            settings.casdoor_client_secret_admin_ops.get_secret_value(),
            settings.casdoor_org_ops,
            "/admin/auth/callback",
        ),
    }
    return table[key]


#: 开发期允许的回调来源。三个 Vite dev server 的端口由 docs/rebuild/02 固定，
#: 也已登记进 init_data.json 的 redirectUris。**只在 environment == "local" 时生效**——
#: 生产环境下 redirect_uri 必须落在 APP_BASE_URL 上，否则拿到授权码的人可以把它
#: 换到自己控制的地址去。
_DEV_ORIGINS: tuple[str, ...] = (
    "http://localhost:5173",
    "http://localhost:5174",
    "http://localhost:5175",
)


def allowed_redirect_uris(app: CasdoorApp) -> tuple[str, ...]:
    """该应用允许的完整 redirect_uri 白名单。

    ``redirect_uri`` 由前端传来（授权请求与令牌请求必须逐字一致，OIDC 规定），
    所以**必须白名单校验**：不校验的话，攻击者可以诱导用户带着自己的 redirect_uri
    发起授权，再拿回来的 code 在这里换成 token。
    """
    origins: tuple[str, ...] = (settings.app_base_url.rstrip("/"),)
    if settings.environment == "local":
        origins += _DEV_ORIGINS
    return tuple(origin + app.callback_path for origin in origins)
