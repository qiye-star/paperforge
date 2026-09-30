"""删除题目的细粒度（``◐``）访问规则（docs/rebuild/11 R3）。

``jianti_domains.identity.policy`` 的 ``QUESTION_DELETE`` 一行给学校管理员与教师都是
``◐``（粗粒度门 ``require(Action.QUESTION_DELETE)`` 已经把学生、平台运营挡在 ``QUESTION_DELETE``
之外，只有这两个角色能走到这里）——本模块只回答"够格之后，这一道题具体能不能删"：

- 教师：只能删自己创建的题（``created_by == ctx.user_id``）；
- 学校管理员：只能删校本题库（``visibility = school``）的题；
- 其余角色一律 ``False``——粗粒度门已经挡住，这里的 ``False`` 只是防御性的兜底，不是真实可达路径。

纯函数，零 IO——调用方（``routers/questions.py::batch_delete_questions``）先按租户展开整组、
取出每一道题的 ``visibility``，逐题调用本函数；任何一道不通过就整批 404（docs/rebuild/11
R8：不静默把题从批量删除里摘掉）。

``created_by`` 参数传入的是**有效创建者**，不是裸的 ``questions.created_by``：识题管道的
INSERT 从不写这一列（``ingestion/repository.py::persist_question``），所以一道 PDF 导入题
永远是 ``questions.created_by IS NULL``——调用方在同一条查询里 join 了 ``documents``，非空
用题目自己的 ``created_by``，否则落到它所属文档的上传者（10f 决策 42：「自己创建」对一道
导入题就是「上传了它」）。两边都是 ``NULL``（上传者账号已被删除，两条外键都 ``SET NULL``）
时这个函数依然按字面比较拒绝——这是唯一真正对应不上任何账号的情形。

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
    if visibility is QuestionVisibility.PUBLIC:
        # 阶段 14 D1：平台公共题只能由运营下架（R5），任何租户角色都不能删（被各租户试卷引用着）。
        return False
    if ctx.role is Role.TEACHER:
        return created_by == ctx.user_id
    if ctx.role is Role.SCHOOL_ADMIN:
        return visibility is QuestionVisibility.SCHOOL
    return False
