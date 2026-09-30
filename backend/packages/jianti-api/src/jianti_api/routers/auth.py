"""``/auth/*``：登录、回调交换、刷新、登出、当前用户。docs/rebuild/05 §3、§6。

路由 path **不许以 ``/api`` 开头**（见 jianti_api/main.py 的 root_path 说明），所以这里挂
``prefix="/auth"``，经 nginx 之后对外是 ``/api/auth/*``。
"""

from __future__ import annotations

from typing import Annotated
from uuid import UUID

from fastapi import APIRouter, Depends, Request, Response
from sqlalchemy.ext.asyncio import AsyncSession

from jianti_adapters.auth.apps import AppKey, get_app
from jianti_adapters.auth.membership import SqlMembershipPort
from jianti_adapters.auth.oidc import authorization_endpoint, exchange_code, logout_url, refresh_tokens
from jianti_adapters.auth.sync import upsert_user
from jianti_adapters.auth.verify import verify_token
from jianti_adapters.db.models.identity import User
from jianti_adapters.identity.invitations import InvitationService
from jianti_api.deps import current_user, ensure_has_usable_tenant, ensure_user_active, get_session
from jianti_api.schemas import CamelModel
from jianti_core.config import settings
from jianti_core.errors import NotFoundError, UnauthenticatedError

router = APIRouter(prefix="/auth", tags=["auth"])

#: 刷新令牌 cookie 只发给 /api/auth/*，不随普通业务请求一起发出——缩小它的暴露面。
_REFRESH_COOKIE_PATH = "/api/auth"


def _cookie_name(app: AppKey) -> str:
    """按应用区分 cookie 名。四个应用（尤其 teacher/student/admin）同源、可能同时登录在
    同一浏览器里，共用一个 cookie 名会让后登录的应用覆盖先登录的应用的刷新令牌。
    """
    return f"jianti_refresh_{app.value}"


def _require_configured_app(app: AppKey) -> None:
    """client_id 为空说明这个应用在当前环境未配置（开发期常见于 admin-ops）。

    统一 404 而不是 400/500——未配置在语义上等同于"这个登录入口不存在"，不该把
    "配置缺失"这个内部细节泄露给客户端。
    """
    if not get_app(app).client_id:
        raise NotFoundError()


def _set_refresh_cookie(response: Response, app: AppKey, refresh_token: str | None) -> None:
    if not refresh_token:
        return
    response.set_cookie(
        key=_cookie_name(app),
        value=refresh_token,
        httponly=True,
        # docs/rebuild/05 §3.2：refresh token 是 httpOnly cookie。本地 http 开发环境没有
        # TLS，Secure cookie 在明文 http 下会被浏览器直接丢弃，所以只在非 local 环境加。
        secure=settings.environment != "local",
        samesite="lax",
        path=_REFRESH_COOKIE_PATH,
    )


class AuthConfigApp(CamelModel):
    app: AppKey
    client_id: str
    organization: str
    authorize_endpoint: str
    #: 前端拼 redirect_uri 用：``window.location.origin + callbackPath``。放在后端而不是
    #: 前端各自硬编码，是因为四个应用的回调路径已经在 deploy/casdoor/init_data.json 里
    #: 登记过一次，不该有第二处需要手动保持同步的副本。
    callback_path: str
    scope: str


class AuthConfigResponse(CamelModel):
    apps: list[AuthConfigApp]


@router.get("/config", response_model=AuthConfigResponse, operation_id="getAuthConfig")
async def get_auth_config() -> AuthConfigResponse:
    """公开端点，登录前就要能拿到。未配置 client_id 的应用不出现在列表里
    （开发环境常见：还没把 Casdoor 凭据填进 deploy/.env 的那几个应用）。
    """
    endpoint = await authorization_endpoint()
    apps = [
        AuthConfigApp(
            app=key,
            client_id=app.client_id,
            organization=app.organization,
            authorize_endpoint=endpoint,
            callback_path=app.callback_path,
            scope="openid profile email",
        )
        for key in AppKey
        if (app := get_app(key)).client_id
    ]
    return AuthConfigResponse(apps=apps)


class MembershipOut(CamelModel):
    tenant_id: UUID
    tenant_name: str
    role: str


class UserOut(CamelModel):
    id: UUID
    display_name: str
    email: str | None
    pool: str


def _user_out(user: User) -> UserOut:
    return UserOut(id=user.id, display_name=user.display_name, email=user.email, pool=user.pool.value)


class ExchangeRequest(CamelModel):
    app: AppKey
    code: str
    code_verifier: str
    redirect_uri: str


class ExchangeResponse(CamelModel):
    access_token: str
    expires_in: int
    user: UserOut
    tenants: list[MembershipOut]


@router.post("/exchange", response_model=ExchangeResponse, operation_id="exchangeAuthCode")
async def exchange(
    payload: ExchangeRequest,
    response: Response,
    session: Annotated[AsyncSession, Depends(get_session)],
) -> ExchangeResponse:
    """docs/rebuild/05 §3.2：code 换 token 在后端做，``client_secret`` 只存在这里。

    前端已经做完 PKCE 与 state 校验（``@jianti/api-client`` 的 callback.ts），本端点只管
    "把 code 换成 token、验签、同步用户、发 cookie"这四步——不重复校验 state，那是前端
    自己发起授权请求时生成的值，后端从未见过原始值，没有可比对的基准。
    """
    _require_configured_app(payload.app)
    app = get_app(payload.app)

    tokens = await exchange_code(
        app, code=payload.code, code_verifier=payload.code_verifier, redirect_uri=payload.redirect_uri
    )
    claims = await verify_token(tokens.access_token)
    user = await upsert_user(session, claims)
    # 阶段 14 R2：停用账号 / 全部空间被停用 → 类型化 403，且不发 refresh cookie；
    # 阶段 14 A4：首次登录按邮箱/casdoor_id 接受待处理邀请，必须在检查可用空间之前。
    ensure_user_active(user)
    await InvitationService().accept_pending_for_user(session, user)
    memberships = await ensure_has_usable_tenant(session, user)

    _set_refresh_cookie(response, payload.app, tokens.refresh_token)
    return ExchangeResponse(
        access_token=tokens.access_token,
        expires_in=tokens.expires_in,
        user=_user_out(user),
        tenants=[
            MembershipOut(tenant_id=m.tenant_id, tenant_name=m.tenant_name, role=m.role.value)
            for m in memberships
        ],
    )


class RefreshRequest(CamelModel):
    app: AppKey


class RefreshResponse(CamelModel):
    access_token: str
    expires_in: int


@router.post("/refresh", response_model=RefreshResponse, operation_id="refreshAuthToken")
async def refresh(
    payload: RefreshRequest,
    request: Request,
    response: Response,
    session: Annotated[AsyncSession, Depends(get_session)],
) -> RefreshResponse:
    """静默刷新：读 cookie，不需要 Authorization 头（旧 access token 多半已经过期了）。"""
    _require_configured_app(payload.app)
    app = get_app(payload.app)

    refresh_token = request.cookies.get(_cookie_name(payload.app))
    if not refresh_token:
        raise UnauthenticatedError()

    tokens = await refresh_tokens(app, refresh_token=refresh_token)
    claims = await verify_token(tokens.access_token)
    # docs/rebuild/05 §5：每次刷新也要重新 upsert——姓名/邮箱可能在 Casdoor 那边被改过。
    user = await upsert_user(session, claims)
    ensure_user_active(user)
    await InvitationService().accept_pending_for_user(session, user)
    await ensure_has_usable_tenant(session, user)

    # Casdoor 不一定在刷新响应里给新的 refresh_token（取决于是否启用轮换），
    # 没给就沿用旧的，不能把 cookie 清空。
    _set_refresh_cookie(response, payload.app, tokens.refresh_token or refresh_token)
    return RefreshResponse(access_token=tokens.access_token, expires_in=tokens.expires_in)


class LogoutRequest(CamelModel):
    app: AppKey
    #: 登出后浏览器落地的地址。保留字段兼容旧前端；Casdoor 只放行登记过的回调地址，
    #: 所以 post_logout_redirect_uri 固定用这个端的回调页，前端回调页认出 ``state`` 再回首页。
    return_to: str = "/"
    #: 当前的 access token，作为 Casdoor 登出的 ``id_token_hint``（Casdoor 按 access token 查令牌表）。
    #: 不传就不送浏览器去 Casdoor（``logoutUrl = null``），见 ``oidc.logout_url``。
    id_token_hint: str | None = None


class LogoutResponse(CamelModel):
    #: Casdoor 的登出地址；provider 未公布 end_session_endpoint 时为 None，
    #: 前端此时只需清本地状态，不必再跳一次 Casdoor。
    logout_url: str | None


@router.post("/logout", response_model=LogoutResponse, operation_id="logout")
async def logout(payload: LogoutRequest, response: Response) -> LogoutResponse:
    response.delete_cookie(key=_cookie_name(payload.app), path=_REFRESH_COOKIE_PATH)
    url = await logout_url(
        id_token=payload.id_token_hint,
        post_logout_redirect_uri=settings.app_base_url.rstrip("/") + get_app(payload.app).callback_path,
    )
    return LogoutResponse(logout_url=url)


class MeResponse(CamelModel):
    user: UserOut
    tenants: list[MembershipOut]


@router.get("/me", response_model=MeResponse, operation_id="getCurrentUser")
async def me(
    user: Annotated[User, Depends(current_user)],
    session: Annotated[AsyncSession, Depends(get_session)],
) -> MeResponse:
    memberships = await SqlMembershipPort(session).list_for_user(user.id)
    return MeResponse(
        user=_user_out(user),
        tenants=[
            MembershipOut(tenant_id=m.tenant_id, tenant_name=m.tenant_name, role=m.role.value)
            for m in memberships
        ],
    )
