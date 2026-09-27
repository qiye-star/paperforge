"""文件夹树规则：名称规范化、层级深度、创建/移动前置校验。

提到顶层的理由与 10f 把 ``normalize_text`` 提到 ``text_compare.py`` 同一条：题库文件夹
（``jianti_domains.bank.folders``）与试卷文件夹（``jianti_domains.papers``）要用同一套规则，
但两个领域互不 import（``setup.cfg`` 的 ``domain-isolation``），所以这套规则只能放在
六个领域都能合法 import 的顶层兄弟模块——与 ``ports.py``、``storage_keys.py``、
``text_compare.py`` 同一处。

从 ``jianti_domains.bank.folders`` 原样剪切（docs/plan/12 Task 1 Step 4）；``bank/folders.py``
现在只做回导出，题库调用方与既有测试的 import 路径不变。``js_length`` 在这里重新定义一份
（而不是 import ``jianti_domains.bank.text_rules``）：import-linter 的 ``domain-isolation``
是全图可达性检查，若这里 import 了 ``bank.text_rules``，将来 ``jianti_domains.papers`` 一旦
直接 import 本模块，就会在依赖图里凿出一条 ``papers -> folder_tree -> bank`` 的间接路径，
判定为跨领域依赖违规——四行代码的重复远比这个坑便宜。

层级约定：**根目录下的第一层深度记为 1**（``folder_depth`` 对 ``parent_id is None`` 的
文件夹返回 1），最深支持到第 8 层——第 9 层即 ``FolderDepthExceededError``。``scope_label``
只影响超限时的提示文案（「题库」/「卷库」），不影响任何判定逻辑。
"""

from __future__ import annotations

import re
from collections.abc import Mapping
from uuid import UUID

from jianti_core.errors import FolderDepthExceededError, NotFoundError, ValidationError

#: 文件夹最多支持的层级数（第 1 层 = 根目录下的直属文件夹）。
MAX_FOLDER_DEPTH = 8

#: 名称里不允许出现的字符：Windows 文件名保留字符 + ASCII 控制字符（旧实现
#: ``lib/question-folder-rules.ts`` 同一条正则，逐字移植）。
_FORBIDDEN = re.compile(r'[\\/:*?"<>|\x00-\x1f]')

#: 连续空白（含制表符、换行）折叠成一个 ASCII 空格；trim 在此之前单独做。
_WHITESPACE_RUN = re.compile(r"\s+")

_INVALID_NAME_MESSAGE = '文件夹名称需为 1-80 个字符，且不能包含 \\ / : * ? " < > |'


def _js_length(value: str) -> int:
    """JS ``String.length``：UTF-16 码元数（astral 字符按代理对算 2）。

    与 ``jianti_domains.bank.text_rules.js_length`` 是同一个算法的独立副本——本模块不
    import ``bank`` 的任何子模块，见模块 docstring。
    """
    return len(value.encode("utf-16-le", "surrogatepass")) // 2


def normalize_folder_name(raw: str) -> str:
    """trim + 连续空白折叠为一个空格；结果需 1~80 个字符（``_js_length``，UTF-16 码元）

    且不含保留字符或控制字符，否则 ``ValidationError``。
    """
    collapsed = _WHITESPACE_RUN.sub(" ", raw.strip())
    length = _js_length(collapsed)
    if not (1 <= length <= 80) or _FORBIDDEN.search(collapsed):
        raise ValidationError(_INVALID_NAME_MESSAGE)
    return collapsed


def folder_depth(folder_id: UUID, parents: Mapping[UUID, UUID | None]) -> int:
    """``folder_id`` 在树里的深度（根下一层 = 1）。

    沿 ``parents`` 向上走到根；途中撞到环，或撞到一个不在 ``parents`` 里的节点（缺父节点，
    数据本不应该出现，属防御性校验），一律 ``ValidationError("上级文件夹不存在")``。
    """
    depth = 0
    seen: set[UUID] = set()
    current: UUID | None = folder_id
    while current is not None:
        if current in seen or current not in parents:
            raise ValidationError("上级文件夹不存在")
        seen.add(current)
        depth += 1
        current = parents[current]
    return depth


def subtree_depth(folder_id: UUID, parents: Mapping[UUID, UUID | None]) -> int:
    """以 ``folder_id`` 为根的子树里最深一支有多少层（自身算 1）。

    与 ``folder_depth``「撞环就抛异常」不同：正常数据里每个 id 在 ``children`` 表里只会作为
    唯一父节点的孩子出现一次，若撞到已经下探过的节点说明数据里出现了环——这里的处置是
    停止继续下探、把该分支记 1 层收尾，而不是抛异常（``check_move`` 在写入路径之外没有机会
    先校验数据是否有环，畸形数据不该让整个请求跟着递归爆栈崩掉）。
    """
    children: dict[UUID | None, list[UUID]] = {}
    for child_id, parent_id in parents.items():
        children.setdefault(parent_id, []).append(child_id)

    def _depth(node: UUID, seen: set[UUID]) -> int:
        if node in seen:
            return 1  # 数据不应出现环，兜底避免递归爆栈
        seen.add(node)
        kids = children.get(node, ())
        if not kids:
            return 1
        return 1 + max(_depth(kid, seen) for kid in kids)

    return _depth(folder_id, set())


def _is_descendant(candidate: UUID, ancestor: UUID, parents: Mapping[UUID, UUID | None]) -> bool:
    """``candidate`` 是否在 ``ancestor`` 的子树里——沿 ``candidate`` 向上走，看途中会不会经过 ``ancestor``。"""
    seen: set[UUID] = {candidate}
    current = parents.get(candidate)
    while current is not None:
        if current == ancestor:
            return True
        if current in seen:
            return False  # 环，理论上不会出现（check_move 本身就是防环的），防御性退出
        seen.add(current)
        current = parents.get(current)
    return False


def check_create(
    parent_id: UUID | None, parents: Mapping[UUID, UUID | None], *, scope_label: str = "题库"
) -> None:
    """新建文件夹的前置校验：目标父文件夹必须存在（``NotFoundError``），且父文件夹本身的深度

    不能已经到顶（``folder_depth(parent) >= MAX_FOLDER_DEPTH`` → ``FolderDepthExceededError``，
    否则新文件夹会落到第 9 层）。``parent_id is None`` 是建在根目录，恒合法。``scope_label``
    只影响超限提示文案（默认「题库」，与今天逐字相同；试卷库场景传「卷库」）。
    """
    if parent_id is None:
        return
    if parent_id not in parents:
        raise NotFoundError()
    if folder_depth(parent_id, parents) >= MAX_FOLDER_DEPTH:
        raise FolderDepthExceededError(f"{scope_label}文件夹最多支持 {MAX_FOLDER_DEPTH} 层")


def check_move(
    folder_id: UUID,
    new_parent_id: UUID | None,
    parents: Mapping[UUID, UUID | None],
    *,
    scope_label: str = "题库",
) -> None:
    """改名/移动的前置校验（``name`` 无关，只管 ``parent_id`` 变化）：

    1. 移到自身 → ``ValidationError("不能把文件夹移动到自身")``；
    2. 新父不存在（跨租户或已删除，同 ``check_create`` 的「父不存在」处置）→ ``NotFoundError``；
    3. 新父在自己的子树里（含新父就是自己的某个子孙）→
       ``ValidationError("不能把文件夹移动到其子文件夹")``；
    4. 移动后最深会落到第几层——``folder_depth(new_parent) + subtree_depth(folder) > 8``
       → ``FolderDepthExceededError``（``scope_label`` 同 ``check_create``）。
    """
    new_depth = 0
    if new_parent_id is not None:
        if new_parent_id == folder_id:
            raise ValidationError("不能把文件夹移动到自身")
        if new_parent_id not in parents:
            raise NotFoundError()
        if _is_descendant(new_parent_id, folder_id, parents):
            raise ValidationError("不能把文件夹移动到其子文件夹")
        new_depth = folder_depth(new_parent_id, parents)
    if new_depth + subtree_depth(folder_id, parents) > MAX_FOLDER_DEPTH:
        raise FolderDepthExceededError(f"{scope_label}文件夹最多支持 {MAX_FOLDER_DEPTH} 层")
