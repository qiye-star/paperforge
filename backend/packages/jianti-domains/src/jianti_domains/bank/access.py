"""删除题目的细粒度（``◐``）访问规则（docs/rebuild/11 R3）。

``jianti_domains.identity.policy`` 的 ``QUESTION_DELETE`` 一行给学校管理员与教师都是
``◐``（粗粒度门 ``require(Action.QUESTION_DELETE)`` 已经把学生、平台运营挡在 ``QUESTION_DELETE``
之外，只有这两个角色能走到这里）——本模块只回答"够格之后，这一道题具体能不能删"：

- 教师：只能删自己创建的题（``created_by == ctx.user_id``）；
- 学校管理员：只能删校本题库（``visibility = school``）的题；
- 其余角色一律 ``False``——粗粒度门已经挡住，这里的 ``False`` 只是防御性的兜底，不是真实可达路径。

纯函数，零 IO——调用方（``routers/questions.py::batch_delete_questions``）先按租户展开整组、
取出每一道题的 ``created_by``/``visibility``，逐题调用本函数；任何一道不通过就整批 404
（docs/rebuild/11 R8：不静默把题从批量删除里摘掉）。

与 ``jianti_domains.billing.access`` 同一个分工形状：那边判 model profile 的可见/可管，这里
判题目的可删——两者都不 import ``jianti_domains.identity``（domain-isolation 契约禁止六个领域
互相 import），只需要 ``jianti_core.types`` 的 ``Role``/``TenantContext`` 就足以表达判断。
"""

from __future__ import annotations

from uuid import UUID

from jianti_core.types import Role, TenantContext
from jianti_domains.enums import QuestionVisibility


def can_delete_question(
    ctx: TenantContext, *, created_by: UUID | None, visibility: QuestionVisibility
) -> bool:
    if ctx.role is Role.TEACHER:
        return created_by == ctx.user_id
    if ctx.role is Role.SCHOOL_ADMIN:
        return visibility is QuestionVisibility.SCHOOL
    return False
