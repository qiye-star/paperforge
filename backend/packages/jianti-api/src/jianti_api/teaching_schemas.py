"""``jianti_domains.teaching`` 相关端点的请求 / 响应模型（docs/plan/13）。

按任务顺序分段追加：本文件目前只有「班级」一段（Task 3，``routers/classes.py``）；后续任务
（作业、批改）会在文件末尾追加各自的段落，请保持这个分段注释的写法，不要把新段落散落插在
中间——这个文件会被多个任务并行追加，段落清晰才不容易互相踩脚。
"""

from __future__ import annotations

from uuid import UUID

from pydantic import ConfigDict, Field

from jianti_api.schemas import CamelModel

# ── 班级（Task 3，``routers/classes.py``）───────────────────────────────────


class ClassSummaryOut(CamelModel):
    """列表 / 建班 / 改班的响应。``myRole`` 是当前账号在这个班的任教角色

    （``lead``/``assistant``），当前账号不在该班的 ``class_teachers`` 里（比如学校管理员
    看别人任教的班）时是 ``None``——前端据此判断"编辑权限"以外的"是否是我的班"标签。
    """

    id: UUID
    name: str
    grade: str
    subject: str
    school_year: str
    archived: bool
    student_count: int
    my_role: str | None = None


class ClassStudentAccountOut(CamelModel):
    """班内学生行挂的已关联账号（没关联时整个 ``account`` 字段是 ``None``，不是这个模型的实例）。"""

    user_id: UUID
    display_name: str


class ClassStudentOut(CamelModel):
    """建 / 删 / 关联账号三个端点，以及班级详情里 ``students`` 数组的每一项。"""

    id: UUID
    student_no: str
    name: str
    seat_number: str | None
    account: ClassStudentAccountOut | None


class ClassDetailOut(ClassSummaryOut):
    students: list[ClassStudentOut]


class StudentAccountOut(CamelModel):
    """``GET /classes/student-accounts``：本租户 ``role=student`` 的成员，供教师挑选来关联

    到花名册行。``linked_student_id`` 非空说明这个账号已经关联了某个学生档案（前端据此
    禁用重复关联、或提示"已关联"）。
    """

    user_id: UUID
    display_name: str
    email: str | None
    linked_student_id: UUID | None


class ClassCreateRequest(CamelModel):
    model_config = ConfigDict(extra="forbid")
    name: str = Field(min_length=1, max_length=40)
    grade: str = Field(min_length=1, max_length=20)
    subject: str = Field(min_length=1, max_length=20, default="数学")
    school_year: str = Field(min_length=1, max_length=20)


class ClassUpdateRequest(CamelModel):
    """全部字段可选——只传其中几个就只改那几项。``archived`` 用 ``is not None`` 判断是否要改

    （不像 ``question_folders.py`` 的 ``parent_id`` 那样需要区分"缺省"与"显式 null"：这里
    没有哪个字段的"清空"语义等于 ``None``，任何一个字段传了就一定是有意义的新值）。
    """

    model_config = ConfigDict(extra="forbid")
    name: str | None = Field(default=None, min_length=1, max_length=40)
    grade: str | None = Field(default=None, min_length=1, max_length=20)
    subject: str | None = Field(default=None, min_length=1, max_length=20)
    school_year: str | None = Field(default=None, min_length=1, max_length=20)
    archived: bool | None = None


class AddClassStudentRequest(CamelModel):
    model_config = ConfigDict(extra="forbid")
    student_no: str = Field(min_length=1, max_length=40)
    name: str = Field(min_length=1, max_length=40)
    seat_number: str | None = Field(default=None, max_length=10)


class LinkStudentAccountRequest(CamelModel):
    """``userId: null`` 解除关联，非空则关联到该账号（须为本租户 ``role=student`` 且未关联

    其他学生行）。
    """

    model_config = ConfigDict(extra="forbid")
    user_id: UUID | None
