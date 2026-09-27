"""比较态文本归一化——几个领域共用的纯函数（10f 起从 ``ingestion.crossvalidate`` 移到顶层）。

``bank`` 的题目指纹（``bank.question_groups``）与 ``ingestion`` 的交叉校验、整卷内容查重都要把文本折叠成同一种
可比较的形式；领域之间不能互相 import（``setup.cfg`` 的 ``domain-isolation``），所以放在顶层，与 ``enums``、
``taxonomy`` 同一处。

## normalize_text() 的移植来源

从旧系统 ``lib/question-variations.ts:16-18`` 的 ``comparableStem`` 逐字符移植：

```ts
function comparableStem(value: string) {
  return value.normalize("NFKC").toLocaleLowerCase("zh-CN")
    .replace(/[\\s，。！？；：、,.!?;:'"“”‘’（）()【】\\[\\]]+/g, "");
}
```

唯一差异：旧 JS 用 ``.toLocaleLowerCase("zh-CN")``（locale 相关），这里用 Python 的 ``.lower()``
（locale 无关）——
中文本身没有大小写，这条差异只影响掺杂在中文里的拉丁字母，在两种实现下大小写折叠结果一致。
"""

from __future__ import annotations

import re
import unicodedata
from typing import Final

#: comparableStem 的标点/空白字符集合，逐字符对齐 lib/question-variations.ts:16-18
#: 的正则——中英文标点、直/弯引号、中英文括号全部覆盖，见模块 docstring。
_PUNCT_AND_SPACE: Final = re.compile(
    r"""[\s，。！？；：、,.!?;:'"“”‘’（）()【】\[\]]+"""
)


def normalize_text(value: str) -> str:
    """NFKC 归一化 + 小写折叠 + 去除空白与标点，供相似度/精确比较使用。

    不用于任何落库字段——纯粹的比较态。
    """
    folded = unicodedata.normalize("NFKC", value).lower()
    return _PUNCT_AND_SPACE.sub("", folded)
