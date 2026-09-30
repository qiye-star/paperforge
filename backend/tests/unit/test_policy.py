"""权限矩阵单测：覆盖 docs/rebuild/01 §3 的**每一格**（32 行 × 4 角色 = 128 格）。

做法不是把矩阵再抄一遍成断言——那样只是把同一份数据写两遍，代码抄错时测试会跟着抄错。
这里把 01 §3 的三张 **markdown 表格原样**贴进来（``_DOC_TABLES``），测试在运行时解析
``●`` / ``◐`` / ``○``，再与 ``policy.decide()`` 逐格比对。于是：

- 代码改了而文档没改 → 红
- 文档改了而代码没改 → 复制新表格进来就红（这一步是人工的，但只此一处）
- 漏了某一行或多了某个 Action → ``test_every_action_maps_to_exactly_one_doc_row`` 红

零 IO，断网可跑（backend/tests/CLAUDE.md 的 ``unit/`` 约定）。
"""

from __future__ import annotations

import pytest

from jianti_core.types import Role
from jianti_domains.identity.policy import Action, Decision, can, decide, needs_resource_check

# ── 以下三段是 docs/rebuild/01 §3 的原文表格，逐字复制，不要改写格式 ──────────────
# 更新顺序：先改 01 的文档 → 再把新表格复制到这里 → 最后改 policy.py 的 _MATRIX。

_DOC_TABLES = """
### 3.1 题库与原卷

| 能力 | 平台运营 | 学校管理员 | 教师 | 学生 |
|---|:---:|:---:|:---:|:---:|
| 上传原卷 PDF | ○ | ○ | ● | ○ |
| 触发 AI 识题 | ○ | ○ | ● | ○ |
| 审核题目并入库 | ○ | ○ | ● | ○ |
| 检索自己的题库 | ○ | ○ | ● | ○ |
| 检索校本题库 | ○ | ● | ● | ○ |
| 检索平台公共题库 | ● | ● | ● | ◐ 仅自主练习 |
| 把题目共享到校本库 | ○ | ● | ● | ○ |
| 维护平台公共题库 | ● | ○ | ○ | ○ |
| 生成变式题 | ○ | ○ | ● | ○ |
| 删除题目 | ○ | ◐ 仅校本库 | ◐ 仅自己创建 | ○ |
| 管理本校题目（下架/退回） | ○ | ● | ○ | ○ |

### 3.2 组卷与作业

| 能力 | 平台运营 | 学校管理员 | 教师 | 学生 |
|---|:---:|:---:|:---:|:---:|
| 组卷 / 编辑试卷 | ○ | ○ | ● | ○ |
| 打印试卷与解析卷 | ○ | ○ | ● | ○ |
| 布置作业到班级 | ○ | ○ | ◐ 仅任教班级 | ○ |
| 作答 | ○ | ○ | ○ | ◐ 仅被布置的 |
| 查看他人答卷 | ○ | ◐ 仅本校统计 | ◐ 仅任教班级 | ○ |
| 批改 / 调分 | ○ | ○ | ◐ 仅任教班级 | ○ |
| 查看自己的错题本 | ○ | ○ | ○ | ● |
| 自主练习 | ○ | ○ | ○ | ● |

### 3.3 管理与运营

| 能力 | 平台运营 | 学校管理员 | 教师 | 学生 |
|---|:---:|:---:|:---:|:---:|
| 创建/停用租户 | ● | ○ | ○ | ○ |
| 管理本校教师账号 | ● | ● | ○ | ○ |
| 管理班级与学生名单 | ○ | ● | ◐ 仅任教班级 | ○ |
| 导入学生名单 CSV | ○ | ● | ◐ 仅任教班级 | ○ |
| 配置平台模型池 | ● | ○ | ○ | ○ |
| 配置自带 API Key | ○ | ● 校级 | ◐ 个人级 | ○ |
| 设置租户配额 | ● | ○ | ○ | ○ |
| 查看用量与账单 | ● 全平台 | ● 本校 | ◐ 个人 | ○ |
| 查看系统健康 | ● | ○ | ○ | ○ |
| 查看本校学情报表 | ○ | ● | ○ | ○ |
| 维护标签目录 | ● | ● 仅本校 | ○ | ○ |
| 维护组卷预设 | ● | ○ | ○ | ○ |
| 管理平台运营账号 | ● | ○ | ○ | ○ |
"""

#: 文档里的中文行标 → Action。**这是唯一的人工映射**，也是矩阵里唯一没法自动比对的一环，
#: 所以 test_every_action_maps_to_exactly_one_doc_row 会反过来验证它既不漏也不多。
_ROW_TO_ACTION: dict[str, Action] = {
    # 3.1 题库与原卷
    "上传原卷 PDF": Action.DOCUMENT_UPLOAD,
    "触发 AI 识题": Action.EXTRACTION_START,
    "审核题目并入库": Action.QUESTION_APPROVE,
    "检索自己的题库": Action.QUESTION_SEARCH_OWN,
    "检索校本题库": Action.QUESTION_SEARCH_SCHOOL,
    "检索平台公共题库": Action.QUESTION_SEARCH_PUBLIC,
    "把题目共享到校本库": Action.QUESTION_SHARE_SCHOOL,
    "维护平台公共题库": Action.PUBLIC_BANK_MANAGE,
    "生成变式题": Action.VARIATION_GENERATE,
    "删除题目": Action.QUESTION_DELETE,
    "管理本校题目（下架/退回）": Action.QUESTION_MODERATE_SCHOOL,
    # 3.2 组卷与作业
    "组卷 / 编辑试卷": Action.PAPER_CREATE,
    "打印试卷与解析卷": Action.PAPER_PRINT,
    "布置作业到班级": Action.ASSIGNMENT_CREATE,
    "作答": Action.SUBMISSION_ANSWER,
    "查看他人答卷": Action.SUBMISSION_VIEW_OTHERS,
    "批改 / 调分": Action.SUBMISSION_GRADE,
    "查看自己的错题本": Action.MISTAKE_BOOK_VIEW,
    "自主练习": Action.PRACTICE_SELF,
    # 3.3 管理与运营
    "创建/停用租户": Action.TENANT_MANAGE,
    "管理本校教师账号": Action.TEACHER_ACCOUNT_MANAGE,
    "管理班级与学生名单": Action.CLASS_MANAGE,
    "导入学生名单 CSV": Action.STUDENT_ROSTER_IMPORT,
    "配置平台模型池": Action.MODEL_POOL_MANAGE,
    "配置自带 API Key": Action.MODEL_KEY_CONFIGURE,
    "设置租户配额": Action.QUOTA_MANAGE,
    "查看用量与账单": Action.USAGE_VIEW,
    "查看系统健康": Action.SYSTEM_HEALTH_VIEW,
    "查看本校学情报表": Action.SCHOOL_REPORT_VIEW,
    "维护标签目录": Action.TAG_CATALOG_MANAGE,
    "维护组卷预设": Action.PRESET_MANAGE,
    "管理平台运营账号": Action.PLATFORM_USER_MANAGE,
}

#: 文档表头的列序：平台运营 / 学校管理员 / 教师 / 学生
_COLUMN_ROLES: tuple[Role, ...] = (Role.PLATFORM_ADMIN, Role.SCHOOL_ADMIN, Role.TEACHER, Role.STUDENT)

_GLYPHS: dict[str, Decision] = {"●": Decision.ALLOW, "◐": Decision.RESTRICTED, "○": Decision.DENY}

_HEADER_LABEL = "能力"


def _parse_doc_tables() -> list[tuple[str, Role, Decision]]:
    """把上面那段 markdown 解析成 (行标, 角色, 期望三态) 的扁平列表。

    单元格里允许有备注（``◐ 仅任教班级``、``● 校级``），取**首字符**作为图例。
    """
    cells: list[tuple[str, Role, Decision]] = []
    for raw in _DOC_TABLES.splitlines():
        line = raw.strip()
        if not line.startswith("|"):
            continue
        columns = [c.strip() for c in line.strip("|").split("|")]
        label = columns[0]
        if label == _HEADER_LABEL or set(label) <= set("-: "):  # 表头行与分隔行
            continue
        assert len(columns) == 1 + len(_COLUMN_ROLES), f"表格列数不对：{line}"
        for role, cell in zip(_COLUMN_ROLES, columns[1:], strict=True):
            glyph = cell[0]
            assert glyph in _GLYPHS, f"无法识别的图例 {cell!r}（行：{label}）"
            cells.append((label, role, _GLYPHS[glyph]))
    return cells


_DOC_CELLS = _parse_doc_tables()


def test_doc_tables_parsed_completely() -> None:
    """解析器本身的自检：32 行 × 4 列 = 128 格，一格不少。

    没有这条的话，解析器悄悄漏掉整张表，下面的逐格测试会变成空跑而依然全绿。
    """
    assert len(_DOC_CELLS) == 128
    assert len({label for label, _, _ in _DOC_CELLS}) == 32


def test_every_action_maps_to_exactly_one_doc_row() -> None:
    """Action 枚举与文档行一一对应：不多不少。"""
    doc_rows = {label for label, _, _ in _DOC_CELLS}
    assert doc_rows == set(_ROW_TO_ACTION), "行标映射与文档表格对不上"
    assert len(set(_ROW_TO_ACTION.values())) == len(_ROW_TO_ACTION), "有两行映射到了同一个 Action"
    assert set(_ROW_TO_ACTION.values()) == set(Action), "Action 枚举与文档行不一一对应"


@pytest.mark.parametrize(
    ("label", "role", "expected"),
    [pytest.param(label, role, expected, id=f"{label}-{role.value}") for label, role, expected in _DOC_CELLS],
)
def test_matrix_cell_matches_doc(label: str, role: Role, expected: Decision) -> None:
    """128 格逐格比对 ``decide()`` 与 01 §3 的表格。"""
    assert decide(role, _ROW_TO_ACTION[label]) is expected


@pytest.mark.parametrize(
    ("label", "role", "expected"),
    [pytest.param(label, role, expected, id=f"{label}-{role.value}") for label, role, expected in _DOC_CELLS],
)
def test_can_and_needs_resource_check_derive_from_cell(label: str, role: Role, expected: Decision) -> None:
    """``can()`` 对 ● 与 ◐ 放行、对 ○ 拒绝；``needs_resource_check()`` 只对 ◐ 为真。

    ◐ 在 ``can()`` 放行是刻意的（还欠一次资源级判断），这条测试把这个约定钉死，
    免得后来者"顺手修正"成 False——那会把「仅任教班级」直接变成全不可用。
    """
    action = _ROW_TO_ACTION[label]
    assert can(role, action) is (expected is not Decision.DENY)
    assert needs_resource_check(role, action) is (expected is Decision.RESTRICTED)


def test_unknown_combinations_default_to_deny() -> None:
    """默认拒绝：矩阵里没登记的组合不能靠"查不到就放行"混过去。"""

    class _FakeRole:
        """一个不在 Role 枚举里的角色值——模拟将来新增角色但忘了补矩阵。"""

    assert decide(_FakeRole(), Action.DOCUMENT_UPLOAD) is Decision.DENY  # type: ignore[arg-type]
    assert can(_FakeRole(), Action.TENANT_MANAGE) is False  # type: ignore[arg-type]


def test_platform_admin_cannot_touch_teaching_workflow() -> None:
    """R2 的一条具体体现：运营账号权力大，但**不是超级用户**。

    平台运营不能传原卷、不能审题、不能组卷、不能批改——这些是租户内的教学数据，
    运营越过租户边界读写它们，多租户隔离就形同虚设。
    """
    for action in (
        Action.DOCUMENT_UPLOAD,
        Action.QUESTION_APPROVE,
        Action.PAPER_CREATE,
        Action.ASSIGNMENT_CREATE,
        Action.SUBMISSION_GRADE,
        Action.CLASS_MANAGE,
    ):
        assert can(Role.PLATFORM_ADMIN, action) is False, action


def test_student_cannot_reach_teacher_or_admin_actions() -> None:
    """学生只有四格非禁止：检索公共题库（受限）、作答（受限）、错题本、自主练习。"""
    allowed = {action for action in Action if can(Role.STUDENT, action)}
    assert allowed == {
        Action.QUESTION_SEARCH_PUBLIC,
        Action.SUBMISSION_ANSWER,
        Action.MISTAKE_BOOK_VIEW,
        Action.PRACTICE_SELF,
    }
