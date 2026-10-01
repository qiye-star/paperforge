"""学生登录账号的纯规则：用户名格式与占位邮箱。"""

from __future__ import annotations

import pytest

from jianti_domains.identity.accounts import is_placeholder_email, is_valid_username, placeholder_email


@pytest.mark.parametrize("name", ["abc", "lilei.01", "Han_Meimei", "a-b-c", "S2026001", "a" * 32])
def test_valid_usernames(name: str) -> None:
    assert is_valid_username(name)


@pytest.mark.parametrize(
    "name", ["", "ab", "a" * 33, "-abc", ".abc", "_abc", "has space", "李雷", "a@b", "a/b"]
)
def test_invalid_usernames(name: str) -> None:
    assert not is_valid_username(name)


def test_placeholder_email_round_trip() -> None:
    email = placeholder_email("LiLei.01")
    assert email == "lilei.01@student.invalid"
    assert is_placeholder_email(email)
    assert is_placeholder_email("X@STUDENT.INVALID")
    assert not is_placeholder_email("kid@example.com")
    assert not is_placeholder_email(None)
    assert not is_placeholder_email("")
