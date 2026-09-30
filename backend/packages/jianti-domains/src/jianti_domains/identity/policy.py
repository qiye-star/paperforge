"""权限矩阵：把 docs/rebuild/01 §3 那三张表变成可执行的集中式策略。

纯函数，零 IO，零框架依赖——``tests/unit/test_policy.py`` 断网可跑。

## 三处与 docs/rebuild/05 §4 示例代码的刻意偏离

**1. 一行矩阵 = 一个 Action，共 32 个**（05 的示例只列了 11 个）。
05 的示例把「创建/停用租户」（仅平台运营）和「管理本校教师账号」（平台运营 + 学校管理员）
都塞进同一个 ``TENANT_MANAGE``，这两行在 01 的矩阵里权限分布并不相同，合并会让其中一格失真。
而 05 的验收清单要求「单测覆盖 01 矩阵每一格」——一一对应才可能做到。

**2. 三态 ``Decision`` 而不是 bool**。01 的图例是 ``● 允许 / ◐ 受限 / ○ 禁止``，压成 bool 就把
「受限」这个信息丢了，调用方无从知道自己还欠一次资源级判断。三态让矩阵与文档逐格同构，
``test_policy.py`` 才能直接对着文档表格比对。

**3. 学校管理员不能批改。** 05 §4 的 ``can_grade()`` 示例写的是
``if ctx.role is Role.SCHOOL_ADMIN: return True``，但 01 §3.2「批改 / 调分」这一行给学校管理员的是
``○``。按 00-ROADMAP.md §八.5 的流程，01 的矩阵是经用户书面确认的权威源，05 的代码片段只是示意，
因此以 01 为准。（该示例已同步修正，见 05 §4。）

## ``◐`` 受限格怎么落地

受限的判断依赖具体资源（「仅任教班级」「仅自己创建」「仅本校统计」），**不在这里做**，因为它需要
``Assignment`` / ``Question`` 这些本阶段还不存在的领域对象。本模块只负责给出
``needs_resource_check()`` 这个挂钩；具体的 ``can_access(ctx, resource)`` 随各自的领域阶段
（11 题库 / 13 学生端 / 14 B 端）落在对应的 ``jianti_domains.<domain>.access`` 里。

调用方的正确用法是两段式::

    if not can(ctx.role, action):                 # 粗粒度：● 与 ◐ 放行，○ 直接 404
        raise NotFoundError()
    if needs_resource_check(ctx.role, action):    # 细粒度：只有 ◐ 需要，各领域自己实现
        ...
"""

from __future__ import annotations

from enum import StrEnum

from jianti_core.types import Role


class Decision(StrEnum):
    """对应 docs/rebuild/01 §3 的图例 ``● = 允许　◐ = 受限（见备注）　○ = 禁止``。"""

    ALLOW = "allow"
    RESTRICTED = "restricted"
    DENY = "deny"


class Action(StrEnum):
    """32 个动作，与 docs/rebuild/01 §3 的 32 行**一一对应、顺序一致**。

    改这里就要同步改 01 的表格和 ``tests/unit/test_policy.py`` 里内嵌的那份表格副本，
    三处对不上测试会红。
    """

    # ── 3.1 题库与原卷 ──────────────────────────────────
    DOCUMENT_UPLOAD = "document:upload"  # 上传原卷 PDF
    EXTRACTION_START = "extraction:start"  # 触发 AI 识题
    QUESTION_APPROVE = "question:approve"  # 审核题目并入库
    QUESTION_SEARCH_OWN = "question:search_own"  # 检索自己的题库
    QUESTION_SEARCH_SCHOOL = "question:search_school"  # 检索校本题库
    QUESTION_SEARCH_PUBLIC = "question:search_public"  # 检索平台公共题库
    QUESTION_SHARE_SCHOOL = "question:share_school"  # 把题目共享到校本库
    PUBLIC_BANK_MANAGE = "public_bank:manage"  # 维护平台公共题库
    VARIATION_GENERATE = "variation:generate"  # 生成变式题
    QUESTION_DELETE = "question:delete"  # 删除题目
    QUESTION_MODERATE_SCHOOL = "question:moderate_school"  # 管理本校题目（下架/退回）

    # ── 3.2 组卷与作业 ──────────────────────────────────
    PAPER_CREATE = "paper:create"  # 组卷 / 编辑试卷
    PAPER_PRINT = "paper:print"  # 打印试卷与解析卷
    ASSIGNMENT_CREATE = "assignment:create"  # 布置作业到班级
    SUBMISSION_ANSWER = "submission:answer"  # 作答
    SUBMISSION_VIEW_OTHERS = "submission:view_others"  # 查看他人答卷
    SUBMISSION_GRADE = "submission:grade"  # 批改 / 调分
    MISTAKE_BOOK_VIEW = "mistake_book:view"  # 查看自己的错题本
    PRACTICE_SELF = "practice:self"  # 自主练习

    # ── 3.3 管理与运营 ──────────────────────────────────
    TENANT_MANAGE = "tenant:manage"  # 创建/停用租户
    TEACHER_ACCOUNT_MANAGE = "teacher_account:manage"  # 管理本校教师账号
    CLASS_MANAGE = "class:manage"  # 管理班级与学生名单
    STUDENT_ROSTER_IMPORT = "student_roster:import"  # 导入学生名单 CSV
    MODEL_POOL_MANAGE = "model_pool:manage"  # 配置平台模型池
    MODEL_KEY_CONFIGURE = "model_key:configure"  # 配置自带 API Key
    QUOTA_MANAGE = "quota:manage"  # 设置租户配额
    USAGE_VIEW = "usage:view"  # 查看用量与账单
    SYSTEM_HEALTH_VIEW = "system_health:view"  # 查看系统健康
    SCHOOL_REPORT_VIEW = "school_report:view"  # 查看本校学情报表
    TAG_CATALOG_MANAGE = "tag_catalog:manage"  # 维护标签目录
    PRESET_MANAGE = "preset:manage"  # 维护组卷预设
    PLATFORM_USER_MANAGE = "platform_user:manage"  # 管理平台运营账号


_A = Decision.ALLOW
_R = Decision.RESTRICTED
_D = Decision.DENY

_PA = Role.PLATFORM_ADMIN
_SA = Role.SCHOOL_ADMIN
_TE = Role.TEACHER
_ST = Role.STUDENT

#: 逐行照抄 docs/rebuild/01 §3 的三张表格，列序与文档一致：平台运营 / 学校管理员 / 教师 / 学生。
#: ``◐`` 的备注以行内注释保留——那正是各领域实现 can_access() 时要落实的语义。
_MATRIX: dict[Action, dict[Role, Decision]] = {
    # ── 3.1 题库与原卷 ───────────────────  平台运营 学校管理员  教师   学生
    Action.DOCUMENT_UPLOAD: {_PA: _D, _SA: _D, _TE: _A, _ST: _D},
    Action.EXTRACTION_START: {_PA: _D, _SA: _D, _TE: _A, _ST: _D},
    Action.QUESTION_APPROVE: {_PA: _D, _SA: _D, _TE: _A, _ST: _D},
    Action.QUESTION_SEARCH_OWN: {_PA: _D, _SA: _D, _TE: _A, _ST: _D},
    Action.QUESTION_SEARCH_SCHOOL: {_PA: _D, _SA: _A, _TE: _A, _ST: _D},
    # 学生：◐ 仅自主练习
    Action.QUESTION_SEARCH_PUBLIC: {_PA: _A, _SA: _A, _TE: _A, _ST: _R},
    Action.QUESTION_SHARE_SCHOOL: {_PA: _D, _SA: _A, _TE: _A, _ST: _D},
    Action.PUBLIC_BANK_MANAGE: {_PA: _A, _SA: _D, _TE: _D, _ST: _D},
    Action.VARIATION_GENERATE: {_PA: _D, _SA: _D, _TE: _A, _ST: _D},
    # 学校管理员：◐ 仅校本库　教师：◐ 仅自己创建
    Action.QUESTION_DELETE: {_PA: _D, _SA: _R, _TE: _R, _ST: _D},
    Action.QUESTION_MODERATE_SCHOOL: {_PA: _D, _SA: _A, _TE: _D, _ST: _D},
    # ── 3.2 组卷与作业 ───────────────────  平台运营 学校管理员  教师   学生
    Action.PAPER_CREATE: {_PA: _D, _SA: _D, _TE: _A, _ST: _D},
    Action.PAPER_PRINT: {_PA: _D, _SA: _D, _TE: _A, _ST: _D},
    # 教师：◐ 仅任教班级
    Action.ASSIGNMENT_CREATE: {_PA: _D, _SA: _D, _TE: _R, _ST: _D},
    # 学生：◐ 仅被布置的
    Action.SUBMISSION_ANSWER: {_PA: _D, _SA: _D, _TE: _D, _ST: _R},
    # 学校管理员：◐ 仅本校统计　教师：◐ 仅任教班级
    Action.SUBMISSION_VIEW_OTHERS: {_PA: _D, _SA: _R, _TE: _R, _ST: _D},
    # 教师：◐ 仅任教班级。学校管理员是 ○——与 05 §4 的 can_grade 示例相反，以 01 为准（见模块 docstring）
    Action.SUBMISSION_GRADE: {_PA: _D, _SA: _D, _TE: _R, _ST: _D},
    Action.MISTAKE_BOOK_VIEW: {_PA: _D, _SA: _D, _TE: _D, _ST: _A},
    Action.PRACTICE_SELF: {_PA: _D, _SA: _D, _TE: _D, _ST: _A},
    # ── 3.3 管理与运营 ───────────────────  平台运营 学校管理员  教师   学生
    Action.TENANT_MANAGE: {_PA: _A, _SA: _D, _TE: _D, _ST: _D},
    Action.TEACHER_ACCOUNT_MANAGE: {_PA: _A, _SA: _A, _TE: _D, _ST: _D},
    # 教师：◐ 仅任教班级
    Action.CLASS_MANAGE: {_PA: _D, _SA: _A, _TE: _R, _ST: _D},
    # 教师：◐ 仅任教班级
    Action.STUDENT_ROSTER_IMPORT: {_PA: _D, _SA: _A, _TE: _R, _ST: _D},
    Action.MODEL_POOL_MANAGE: {_PA: _A, _SA: _D, _TE: _D, _ST: _D},
    # 学校管理员：● 校级　教师：◐ 个人级
    Action.MODEL_KEY_CONFIGURE: {_PA: _D, _SA: _A, _TE: _R, _ST: _D},
    Action.QUOTA_MANAGE: {_PA: _A, _SA: _D, _TE: _D, _ST: _D},
    # 平台运营：● 全平台　学校管理员：● 本校　教师：◐ 个人
    Action.USAGE_VIEW: {_PA: _A, _SA: _A, _TE: _R, _ST: _D},
    Action.SYSTEM_HEALTH_VIEW: {_PA: _A, _SA: _D, _TE: _D, _ST: _D},
    Action.SCHOOL_REPORT_VIEW: {_PA: _D, _SA: _A, _TE: _D, _ST: _D},
    # 学校管理员：● 仅本校（运营侧走 require_ops，不经 require(Action)）
    Action.TAG_CATALOG_MANAGE: {_PA: _A, _SA: _A, _TE: _D, _ST: _D},
    Action.PRESET_MANAGE: {_PA: _A, _SA: _D, _TE: _D, _ST: _D},
    Action.PLATFORM_USER_MANAGE: {_PA: _A, _SA: _D, _TE: _D, _ST: _D},
}


def decide(role: Role, action: Action) -> Decision:
    """返回矩阵里那一格的原始三态。未登记的组合按 DENY 处理——默认拒绝，不是默认放行。"""
    return _MATRIX.get(action, {}).get(role, Decision.DENY)


def can(role: Role, action: Action) -> bool:
    """粗粒度判定：``●`` 与 ``◐`` 都放行，``○`` 拒绝。

    ``◐`` 在这里放行是**故意的**——受限格还欠一次资源级判断，由调用方在拿到具体资源后补上。
    只看这个函数就下最终结论，会把「仅任教班级」放大成「全校」。配套用 ``needs_resource_check()``。
    """
    return decide(role, action) is not Decision.DENY


def needs_resource_check(role: Role, action: Action) -> bool:
    """这一格是不是 ``◐``——即 ``can()`` 放行之后还必须做一次资源级判断。"""
    return decide(role, action) is Decision.RESTRICTED
