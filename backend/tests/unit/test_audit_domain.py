"""阶段 14 R7：审计动作全集与 detail 脱敏。"""

from datetime import UTC, datetime
from decimal import Decimal
from enum import StrEnum
from json import dumps
from uuid import uuid4

from jianti_domains.audit import AuditAction, scrub_detail

R7_ACTIONS = {
    "tenant.create", "tenant.disable", "tenant.enable", "tenant.soft_delete", "tenant.restore",
    "quota.upsert", "quota.delete",
    "model_profile.create", "model_profile.update", "model_profile.delete",
    "model_profile.set_default", "model_profile.reprice",
    "public_question.adopt", "public_question.takedown",
    "preset.publish", "preset.retire",
    "member.invite", "member.revoke_invite", "member.disable", "member.enable",
    "roster.import", "school_question.takedown", "tenant_admin.invite",
    "user.disable", "user.enable", "tag_catalog.change",
    "tenant.update",
    "public_question.republish",
    "public_question.update",
    "question.share",
    "question.unshare",
    "user.reset_password",
    "user.change_password",
    "user.update_profile",
    "student.account_create",
}  # fmt: skip


def test_action_set_matches_r7_exactly() -> None:
    assert {a.value for a in AuditAction} == R7_ACTIONS


def test_action_values_fit_the_column() -> None:
    assert all(len(a.value) <= 64 for a in AuditAction)


def test_scrub_removes_credential_keys_at_any_depth_and_separator_style() -> None:
    detail = {
        "name": "x",
        "apiKey": "sk-1",
        "API_KEY": "sk-2",
        "password": "p",
        "initialPassword": "p",
        "clientSecret": "s",
        "access_token": "t",
        "token": "t",
        "nested": {"refreshToken": "t", "keep": 1, "deep": [{"secret": "s", "ok": True}]},
    }
    assert scrub_detail(detail) == {"name": "x", "nested": {"keep": 1, "deep": [{"ok": True}]}}


def test_scrub_keeps_usage_numbers_named_like_tokens() -> None:
    assert scrub_detail({"inputTokens": 3, "tokenCount": 4}) == {"inputTokens": 3, "tokenCount": 4}


def test_scrub_output_is_json_serializable() -> None:
    class Color(StrEnum):
        RED = "red"

    out = scrub_detail(
        {"id": uuid4(), "price": Decimal("1.5"), "at": datetime(2026, 1, 1, tzinfo=UTC), "c": Color.RED,
         "s": {1}, "t": (1, "a")}
    )  # fmt: skip
    dumps(out)
    assert out["c"] == "red" and out["price"] == "1.5"


def test_scrub_handles_empty_and_none_and_does_not_mutate_input() -> None:
    assert scrub_detail(None) == {}
    assert scrub_detail({}) == {}
    original = {"password": "p", "a": {"token": "t"}}
    scrub_detail(original)
    assert original == {"password": "p", "a": {"token": "t"}}
