"""题库文件夹规则——已提到顶层 ``jianti_domains.folder_tree``（docs/plan/12 Task 1 Step 4，
与 10f 把 ``normalize_text`` 提到 ``text_compare.py`` 同一先例：题库与试卷两个领域都要用
同一套 8 层 / 80 字 / 同级不重名规则，但领域之间不能互相 import）。

这里只做回导出，题库调用方（``jianti_adapters.bank.folder_repository``、
``jianti_api.routers.question_folders``）与既有测试（``tests/unit/test_folder_rules.py``）
的 import 路径不用跟着改。``check_create``/``check_move`` 的 ``scope_label`` 关键字参数在
这里不传，沿用顶层模块的默认值「题库」。
"""

from __future__ import annotations

from jianti_domains.folder_tree import MAX_FOLDER_DEPTH as MAX_FOLDER_DEPTH
from jianti_domains.folder_tree import check_create as check_create
from jianti_domains.folder_tree import check_move as check_move
from jianti_domains.folder_tree import folder_depth as folder_depth
from jianti_domains.folder_tree import normalize_folder_name as normalize_folder_name
from jianti_domains.folder_tree import subtree_depth as subtree_depth
