"""``jianti_domains.bank.folders``：题库文件夹的名称规范化、深度计算、创建/移动前置校验。

旧 ``lib/question-folder-rules.ts`` 的规则移植（docs/rebuild/11 Task 6，全局约束「文件夹」条）：
最多 8 层、名称 trim + 空白折叠、1~80 字（``js_length``）、不含保留字符与控制字符、同级不重名
（重名校验在仓储层，这里只测纯逻辑）。
"""

from __future__ import annotations

from uuid import UUID, uuid4

import pytest

from jianti_core.errors import FolderDepthExceededError, NotFoundError, ValidationError
from jianti_domains.bank.folders import (
    check_create,
    check_move,
    folder_depth,
    normalize_folder_name,
    subtree_depth,
)


def _chain(length: int) -> tuple[dict[UUID, UUID | None], list[UUID]]:
    """造一条长度为 ``length`` 的链：``ids[0]`` 在根下（``parent_id=None``），

    ``ids[i]`` 的父是 ``ids[i-1]``。
    """
    ids = [uuid4() for _ in range(length)]
    parents: dict[UUID, UUID | None] = {}
    for i, folder_id in enumerate(ids):
        parents[folder_id] = ids[i - 1] if i > 0 else None
    return parents, ids


# ── normalize_folder_name ────────────────────────────────────────────────────


def test_normalize_trims_and_collapses_internal_whitespace() -> None:
    assert normalize_folder_name("  数学   压轴题 \t\n") == "数学 压轴题"


def test_normalize_rejects_empty_after_trim() -> None:
    with pytest.raises(ValidationError):
        normalize_folder_name("   ")


def test_normalize_accepts_80_chars() -> None:
    name = "字" * 80
    assert normalize_folder_name(name) == name


def test_normalize_rejects_81_chars() -> None:
    with pytest.raises(ValidationError):
        normalize_folder_name("字" * 81)


@pytest.mark.parametrize("char", list('\\/:*?"<>|'))
def test_normalize_rejects_each_forbidden_character(char: str) -> None:
    with pytest.raises(ValidationError):
        normalize_folder_name(f"文件夹{char}名")


def test_normalize_rejects_control_character() -> None:
    with pytest.raises(ValidationError):
        normalize_folder_name("文件夹\x07名")


def test_normalize_error_message_is_exact() -> None:
    with pytest.raises(ValidationError) as exc_info:
        normalize_folder_name("")
    assert exc_info.value.message == '文件夹名称需为 1-80 个字符，且不能包含 \\ / : * ? " < > |'


# ── folder_depth / subtree_depth ─────────────────────────────────────────────


def test_folder_depth_root_child_is_1() -> None:
    parents, ids = _chain(1)
    assert folder_depth(ids[0], parents) == 1


def test_folder_depth_nested() -> None:
    parents, ids = _chain(5)
    assert folder_depth(ids[-1], parents) == 5


def test_folder_depth_missing_parent_raises() -> None:
    dangling = uuid4()
    parents = {dangling: uuid4()}  # 引用了一个不在映射里的父节点
    with pytest.raises(ValidationError):
        folder_depth(dangling, parents)


def test_folder_depth_cycle_raises() -> None:
    a, b = uuid4(), uuid4()
    parents = {a: b, b: a}  # 互为父子，闭环
    with pytest.raises(ValidationError):
        folder_depth(a, parents)


def test_subtree_depth_leaf_is_1() -> None:
    parents, ids = _chain(1)
    assert subtree_depth(ids[0], parents) == 1


def test_subtree_depth_counts_deepest_branch() -> None:
    parents, ids = _chain(3)  # ids[0] -> ids[1] -> ids[2]
    assert subtree_depth(ids[0], parents) == 3
    assert subtree_depth(ids[1], parents) == 2
    assert subtree_depth(ids[2], parents) == 1


def test_subtree_depth_cycle_does_not_raise_or_overflow() -> None:
    # 畸形数据：a 与 b 互为父子，闭环。与 folder_depth 的「撞环就抛异常」不同，
    # subtree_depth 撞到已下探过的节点时就地停止，返回一个有限值，而不是递归爆栈
    # （RecursionError）或抛异常——Task 13 复审 Important 发现在前端 subtreeHeight
    # 的同一条规则，这里是后端镜像。
    a, b = uuid4(), uuid4()
    parents = {a: b, b: a}
    assert subtree_depth(a, parents) == 3
    assert subtree_depth(b, parents) == 3


# ── check_create ─────────────────────────────────────────────────────────────


def test_check_create_at_root_is_always_valid() -> None:
    check_create(None, {})


def test_check_create_missing_parent_is_not_found() -> None:
    with pytest.raises(NotFoundError):
        check_create(uuid4(), {})


def test_check_create_under_depth_7_parent_passes() -> None:
    parents, ids = _chain(7)
    check_create(ids[-1], parents)  # 新文件夹会落到第 8 层，允许


def test_check_create_under_depth_8_parent_is_rejected() -> None:
    parents, ids = _chain(8)
    with pytest.raises(FolderDepthExceededError):
        check_create(ids[-1], parents)  # 新文件夹会落到第 9 层，拒绝


# ── check_move ───────────────────────────────────────────────────────────────


def test_check_move_to_self_is_rejected() -> None:
    folder_id = uuid4()
    parents = {folder_id: None}
    with pytest.raises(ValidationError):
        check_move(folder_id, folder_id, parents)


def test_check_move_to_missing_parent_is_not_found() -> None:
    folder_id = uuid4()
    parents = {folder_id: None}
    with pytest.raises(NotFoundError):
        check_move(folder_id, uuid4(), parents)


def test_check_move_into_own_descendant_is_rejected() -> None:
    parents, ids = _chain(3)  # ids[0] -> ids[1] -> ids[2]
    with pytest.raises(ValidationError):
        check_move(ids[0], ids[2], parents)  # 把 ids[0] 挪到自己的孙子文件夹下


def test_check_move_ancestor_depth_5_subtree_3_passes() -> None:
    """``(ancestor 5, subtree 3)``：移动后最深第 8 层，允许（brief 指定的黄金用例）。"""
    ancestor_parents, ancestor_ids = _chain(5)
    new_parent = ancestor_ids[-1]
    folder_parents, folder_ids = _chain(3)
    folder_id = folder_ids[0]
    parents: dict[UUID, UUID | None] = {**ancestor_parents, **folder_parents}
    check_move(folder_id, new_parent, parents)


def test_check_move_ancestor_depth_6_subtree_3_is_rejected() -> None:
    """``(6, 3)``：移动后最深第 9 层，拒绝（brief 指定的黄金用例）。"""
    ancestor_parents, ancestor_ids = _chain(6)
    new_parent = ancestor_ids[-1]
    folder_parents, folder_ids = _chain(3)
    folder_id = folder_ids[0]
    parents: dict[UUID, UUID | None] = {**ancestor_parents, **folder_parents}
    with pytest.raises(FolderDepthExceededError):
        check_move(folder_id, new_parent, parents)


def test_check_move_to_root_checks_subtree_depth_only() -> None:
    """移到根目录（``new_parent_id=None``）时，只要子树本身不超过 8 层就放行。"""
    parents, ids = _chain(8)
    check_move(ids[0], None, parents)  # 整条链子树深度 8，移到根之后仍是 8 层，允许


def test_check_move_to_root_rejects_when_subtree_alone_exceeds_limit() -> None:
    parents, ids = _chain(9)
    with pytest.raises(FolderDepthExceededError):
        check_move(ids[0], None, parents)
