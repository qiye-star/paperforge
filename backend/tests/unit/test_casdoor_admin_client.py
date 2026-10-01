"""``CasdoorAdminClient``（httpx MockTransport）与 ``FakeCasdoorAdmin``、日志脱敏（阶段 14 A4）。"""

# ruff: noqa: S106  -- 测试里的假密码/假令牌

from __future__ import annotations

import json
import logging
from typing import Any

import httpx
import pytest

from jianti_adapters.auth.casdoor_admin import (
    CasdoorAdminClient,
    FakeCasdoorAdmin,
    UnconfiguredCasdoorAdmin,
)
from jianti_core.errors import CasdoorAdminError, CasdoorAdminUnavailableError
from jianti_core.logging import JsonFormatter, SecretParamFilter, redact_url_secrets

_SECRET = "super-secret-value"  # noqa: S105 -- 测试哨兵


def _client(handler: Any) -> CasdoorAdminClient:
    return CasdoorAdminClient(
        base_url="http://casdoor.test",
        client_id="mgmt-id",
        client_secret=_SECRET,
        transport=httpx.MockTransport(handler),
    )


async def test_create_user_posts_add_user_then_reads_back_id() -> None:
    seen: list[httpx.Request] = []

    def handler(request: httpx.Request) -> httpx.Response:
        seen.append(request)
        if request.url.path == "/api/add-user":
            return httpx.Response(200, json={"status": "ok", "data": "Affected"})
        return httpx.Response(200, json={"status": "ok", "data": {"id": "uuid-1", "name": "amy-ab12"}})

    ref = await _client(handler).create_user(
        organization="jianti-biz",
        username="amy-ab12",
        display_name="amy",
        email="a@b.cn",
        password="Pw123456",
    )
    assert (ref.casdoor_id, ref.username) == ("uuid-1", "amy-ab12")
    add, get = seen
    assert add.method == "POST"
    assert add.url.params["clientId"] == "mgmt-id"
    assert add.url.params["clientSecret"] == _SECRET
    assert str(add.url).startswith("http://casdoor.test/api/add-user")
    body = json.loads(add.content)
    assert body["owner"] == "jianti-biz"
    assert body["name"] == "amy-ab12"
    assert body["email"] == "a@b.cn"
    assert get.url.params["id"] == "jianti-biz/amy-ab12"


async def test_find_user_by_email_returns_ref_or_none() -> None:
    def handler(request: httpx.Request) -> httpx.Response:
        assert request.url.path == "/api/get-user"
        assert request.url.params["owner"] == "jianti-biz"
        if request.url.params["email"] == "hit@x.cn":
            return httpx.Response(200, json={"status": "ok", "data": {"id": "u9", "name": "hit"}})
        return httpx.Response(200, json={"status": "ok", "data": None})

    client = _client(handler)
    hit = await client.find_user_by_email("jianti-biz", "hit@x.cn")
    assert hit is not None
    assert hit.casdoor_id == "u9"
    assert await client.find_user_by_email("jianti-biz", "miss@x.cn") is None


async def test_set_forbidden_updates_user_with_flag() -> None:
    posted: list[dict[str, Any]] = []

    def handler(request: httpx.Request) -> httpx.Response:
        if request.url.path == "/api/get-user":
            return httpx.Response(
                200, json={"status": "ok", "data": {"id": "u1", "name": "amy", "isForbidden": False}}
            )
        assert request.url.path == "/api/update-user"
        assert request.url.params["id"] == "jianti-biz/amy"
        posted.append(json.loads(request.content))
        return httpx.Response(200, json={"status": "ok", "data": "Affected"})

    await _client(handler).set_forbidden("jianti-biz", "amy", True)
    assert posted[0]["isForbidden"] is True
    assert posted[0]["name"] == "amy"


async def test_find_user_by_username_looks_up_by_org_slash_name() -> None:
    def handler(request: httpx.Request) -> httpx.Response:
        assert request.url.path == "/api/get-user"
        if request.url.params["id"] == "jianti-biz/lilei":
            return httpx.Response(200, json={"status": "ok", "data": {"id": "u7", "name": "lilei"}})
        return httpx.Response(200, json={"status": "ok", "data": None})

    client = _client(handler)
    ref = await client.find_user_by_username("jianti-biz", "lilei")
    assert ref is not None and (ref.casdoor_id, ref.username) == ("u7", "lilei")
    assert await client.find_user_by_username("jianti-biz", "nobody") is None


async def test_update_user_changes_only_given_fields_and_keeps_the_rest() -> None:
    posted: list[dict[str, Any]] = []

    def handler(request: httpx.Request) -> httpx.Response:
        if request.url.path == "/api/get-user":
            return httpx.Response(
                200,
                json={
                    "status": "ok",
                    "data": {
                        "id": "u1",
                        "name": "amy",
                        "email": "old@x.cn",
                        "displayName": "旧名",
                        "isForbidden": True,
                    },
                },
            )
        assert request.url.path == "/api/update-user"
        assert request.url.params["id"] == "jianti-biz/amy"
        posted.append(json.loads(request.content))
        return httpx.Response(200, json={"status": "ok", "data": "Affected"})

    client = _client(handler)
    await client.update_user(organization="jianti-biz", username="amy", email="new@x.cn")
    assert (posted[0]["email"], posted[0]["displayName"], posted[0]["isForbidden"]) == (
        "new@x.cn",
        "旧名",
        True,
    )
    await client.update_user(organization="jianti-biz", username="amy", display_name="新名")
    assert (posted[1]["email"], posted[1]["displayName"]) == ("old@x.cn", "新名")


async def test_update_user_missing_user_is_502_user_not_found() -> None:
    def handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(200, json={"status": "ok", "data": None})

    with pytest.raises(CasdoorAdminError) as info:
        await _client(handler).update_user(organization="o", username="ghost", email="a@b.cn")
    assert info.value.extra["reason"] == "user_not_found"


async def test_status_error_maps_to_502_without_leaking_body() -> None:
    def handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(200, json={"status": "error", "msg": f"echo {_SECRET}"})

    with pytest.raises(CasdoorAdminError) as info:
        await _client(handler).find_user_by_email("o", "a@b.cn")
    assert info.value.status == 502
    assert info.value.code == "casdoor_admin_failed"
    assert _SECRET not in json.dumps(info.value.extra)
    assert _SECRET not in info.value.message


async def test_http_error_and_bad_json_map_to_502() -> None:
    with pytest.raises(CasdoorAdminError) as info:
        await _client(lambda r: httpx.Response(500, text="boom")).find_user_by_email("o", "a@b.cn")
    assert info.value.extra["upstream_status"] == 500

    with pytest.raises(CasdoorAdminError):
        await _client(lambda r: httpx.Response(200, text="<html>")).find_user_by_email("o", "a@b.cn")


async def test_transport_error_maps_to_502_and_hides_url() -> None:
    def handler(request: httpx.Request) -> httpx.Response:
        raise httpx.ConnectTimeout("timeout talking to " + str(request.url))

    with pytest.raises(CasdoorAdminError) as info:
        await _client(handler).find_user_by_email("o", "a@b.cn")
    assert _SECRET not in info.value.message
    assert _SECRET not in json.dumps(info.value.extra)
    assert info.value.__cause__ is None


def test_repr_hides_secret() -> None:
    assert _SECRET not in repr(_client(lambda r: httpx.Response(200)))


async def test_unconfigured_stub_raises_503_everywhere() -> None:
    stub = UnconfiguredCasdoorAdmin()
    with pytest.raises(CasdoorAdminUnavailableError) as info:
        await stub.find_user_by_email("o", "a@b.cn")
    assert info.value.status == 503
    assert info.value.code == "casdoor_admin_unavailable"
    with pytest.raises(CasdoorAdminUnavailableError):
        await stub.create_user(organization="o", username="u", display_name="d", email="e", password="p")
    with pytest.raises(CasdoorAdminUnavailableError):
        await stub.set_forbidden("o", "u", True)
    with pytest.raises(CasdoorAdminUnavailableError):
        await stub.find_user_by_username("o", "u")
    with pytest.raises(CasdoorAdminUnavailableError):
        await stub.update_user(organization="o", username="u", email="a@b.cn")


async def test_fake_records_calls_and_finds_by_email_case_insensitively() -> None:
    fake = FakeCasdoorAdmin()
    ref = await fake.create_user(
        organization="o", username="amy", display_name="Amy", email="Amy@X.cn", password="pw"
    )
    assert await fake.find_user_by_email("o", "amy@x.cn") == ref
    assert await fake.find_user_by_email("other", "amy@x.cn") is None
    await fake.set_forbidden("o", "amy", True)
    assert fake.users[("o", "amy")]["forbidden"] is True
    assert [name for name, _ in fake.calls][:2] == ["create_user", "find_user_by_email"]
    assert fake.calls_named("set_forbidden") == [{"organization": "o", "username": "amy", "forbidden": True}]


# ── 日志脱敏 ────────────────────────────────────────────────────────


def test_redact_url_secrets_masks_values_and_keeps_keys() -> None:
    text = f"POST http://c/api/add-user?clientId=abc&clientSecret={_SECRET}&x=1 done"
    out = redact_url_secrets(text)
    assert _SECRET not in out
    assert "clientSecret=***REDACTED***&x=1" in out
    assert "clientId=abc" in out


def test_secret_param_filter_scrubs_httpx_style_records() -> None:
    record = logging.LogRecord(
        "httpx",
        logging.INFO,
        __file__,
        1,
        'HTTP Request: %s "%s"',
        (f"POST http://c/x?clientSecret={_SECRET}", "200"),
        None,
    )
    assert SecretParamFilter().filter(record)
    assert _SECRET not in record.getMessage()


def test_json_formatter_redacts_msg() -> None:
    record = logging.LogRecord(
        "jianti.x", logging.WARNING, __file__, 1, f"url ?clientSecret={_SECRET}", None, None
    )
    assert _SECRET not in JsonFormatter().format(record)


async def test_set_password_posts_form_body_and_keeps_password_out_of_the_url() -> None:
    seen: list[httpx.Request] = []

    def handler(request: httpx.Request) -> httpx.Response:
        seen.append(request)
        return httpx.Response(200, json={"status": "ok", "data": "Affected"})

    await _client(handler).set_password(organization="jianti-biz", username="amy", new_password="NewPw-9999")
    (req,) = seen
    assert req.method == "POST" and req.url.path == "/api/set-password"
    assert "NewPw-9999" not in str(req.url)
    form = dict(httpx.QueryParams(req.content.decode()))
    assert form == {
        "userOwner": "jianti-biz",
        "userName": "amy",
        "oldPassword": "",
        "newPassword": "NewPw-9999",
    }


async def test_find_user_by_id_checks_owner_so_pools_cannot_cross() -> None:
    def handler(request: httpx.Request) -> httpx.Response:
        assert request.url.params["userId"] == "uuid-1"
        return httpx.Response(
            200, json={"status": "ok", "data": {"id": "uuid-1", "name": "amy", "owner": "jianti-ops"}}
        )

    client = _client(handler)
    assert await client.find_user_by_id("jianti-biz", "uuid-1") is None
    ref = await client.find_user_by_id("jianti-ops", "uuid-1")
    assert ref is not None and ref.username == "amy"


async def test_find_user_by_id_returns_none_when_missing() -> None:
    def handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(200, json={"status": "ok", "data": None})

    assert await _client(handler).find_user_by_id("jianti-biz", "nope") is None
