"""Casdoor 签发的 access token 里我们用得到的那几个 claim。

Casdoor 的 ``tokenFormat: "JWT"``（见 deploy/casdoor/init_data.json）会把整个 user 对象
内联进 payload，**组织名在 ``owner`` 里而不是 ``organization``**。这是 Casdoor 自己的
Claims 结构（内嵌 ``*User``）决定的，与标准 OIDC 的字段命名不一致。

为了不把这个细节扩散到上层，这里用 ``AliasChoices`` 同时接受 ``owner`` 与 ``organization``：
若将来把某个应用改成 ``tokenFormat: "JWT-Standard"``，或 Casdoor 版本换了字段名，
上层代码（``require_ops`` 等）不用跟着改。

**只取认证与显示必需的字段**，docs/rebuild/05 §5：不要把密码、手机号等敏感字段镜像到本地。
"""

from __future__ import annotations

from pydantic import AliasChoices, BaseModel, ConfigDict, Field


class TokenClaims(BaseModel):
    """已验签、已过 iss/aud/exp 校验之后的 claim 视图。

    构造出这个对象就意味着 token 是可信的——所有校验都在 ``verify.py`` 里做完了，
    不要在别处再拿未验签的 payload 去 ``model_validate``。
    """

    model_config = ConfigDict(populate_by_name=True, extra="ignore")

    #: Casdoor 用户的全局唯一 id，对应本地 users.casdoor_id
    sub: str
    iss: str
    exp: int
    iat: int

    #: 认证池的判定依据：等于 settings.casdoor_org_ops 才是运营账号。
    #: 风险 R2 的核心字段——运营端点的准入完全靠它。
    organization: str = Field(validation_alias=AliasChoices("owner", "organization"))

    name: str | None = None
    display_name: str | None = Field(
        default=None, validation_alias=AliasChoices("displayName", "display_name")
    )
    email: str | None = None
    preferred_username: str | None = None

    @property
    def resolved_display_name(self) -> str:
        """镜像进本地 users.display_name 的值。

        优先级照搬旧系统 ``app/chatgpt-auth.ts`` 的 ``fullName ?? email``：
        先用人类可读的姓名，退到登录名，最后退到 email，都没有就用 sub（总比空字符串强，
        display_name 列是 NOT NULL）。
        """
        for candidate in (self.display_name, self.name, self.preferred_username, self.email):
            if candidate:
                return candidate
        return self.sub
