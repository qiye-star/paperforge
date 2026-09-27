"""``jianti_domains.folder_tree`` 的 ``scope_label`` 行为——试卷库场景。

题库场景（默认 ``scope_label="题库"``）的全部判定逻辑已经由 ``test_folder_rules.py``
（照旧覆盖 ``jianti_domains.bank.folders`` 的回导出名字）覆盖，``folder_tree.py`` 就是从
那里原样搬来的实现，这里不重复造轮子，只钉住 ``scope_label`` 影响的那一处文案。
"""

from __future__ import annotations

from uuid import UUID, uuid4

import pytest

from jianti_core.errors import FolderDepthExceededError
from jianti_domains.folder_tree import check_create, check_move


def _chain(length: int) -> tuple[dict[UUID, UUID | None], list[UUID]]:
    ids = [uuid4() for _ in range(length)]
    parents: dict[UUID, UUID | None] = {}
    for i, folder_id in enumerate(ids):
        parents[folder_id] = ids[i - 1] if i > 0 else None
    return parents, ids


def test_check_create_default_scope_label_is_bank() -> None:
    parents, ids = _chain(8)
    with pytest.raises(FolderDepthExceededError) as exc_info:
        check_create(ids[-1], parents)
    assert exc_info.value.message == "题库文件夹最多支持 8 层"


def test_check_create_uses_paper_scope_label() -> None:
    parents, ids = _chain(8)
    with pytest.raises(FolderDepthExceededError) as exc_info:
        check_create(ids[-1], parents, scope_label="卷库")
    assert exc_info.value.message == "卷库文件夹最多支持 8 层"


def test_check_move_uses_paper_scope_label() -> None:
    """``(ancestor 6, subtree 3)``：与 ``test_folder_rules.py`` 的黄金用例同一组数据，

    只是 ``scope_label`` 换成「卷库」。
    """
    ancestor_parents, ancestor_ids = _chain(6)
    new_parent = ancestor_ids[-1]
    folder_parents, folder_ids = _chain(3)
    folder_id = folder_ids[0]
    parents: dict[UUID, UUID | None] = {**ancestor_parents, **folder_parents}
    with pytest.raises(FolderDepthExceededError) as exc_info:
        check_move(folder_id, new_parent, parents, scope_label="卷库")
    assert exc_info.value.message == "卷库文件夹最多支持 8 层"
