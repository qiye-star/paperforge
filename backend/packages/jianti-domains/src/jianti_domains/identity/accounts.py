"""学生登录账号的纯规则：用户名格式、占位邮箱。

学生通常没有邮箱，而账号服务（Casdoor）要求每个用户有一个邮箱且组织内唯一，所以新建学生账号时
先写一个**占位邮箱** ``{用户名}@student.invalid``（``.invalid`` 是保留顶级域，发不出邮件）。
管理员之后可以把占位邮箱换成学生自己的真实邮箱；换成真实邮箱后学生既能用用户名也能用邮箱登录。
"""

from __future__ import annotations

import re

PLACEHOLDER_EMAIL_DOMAIN = "student.invalid"

#: 登录用户名：3～32 位，字母 / 数字开头，其后可含字母、数字、``_``、``.``、``-``。
#: 只放行 ASCII——用户名是要被人手输进登录框、写在纸条上的，别给中文输入法与相似字符留空子。
USERNAME_PATTERN = r"^[A-Za-z0-9][A-Za-z0-9_.-]{2,31}$"
_USERNAME_RE = re.compile(USERNAME_PATTERN)

USERNAME_RULE_HINT = "3～32 位，字母或数字开头，可含字母、数字、下划线、点和短横线"


def is_valid_username(value: str) -> bool:
    return _USERNAME_RE.fullmatch(value) is not None


def placeholder_email(username: str) -> str:
    return f"{username}@{PLACEHOLDER_EMAIL_DOMAIN}".lower()


def is_placeholder_email(email: str | None) -> bool:
    return email is not None and email.lower().endswith(f"@{PLACEHOLDER_EMAIL_DOMAIN}")
