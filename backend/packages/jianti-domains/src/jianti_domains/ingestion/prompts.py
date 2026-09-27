"""识题系统提示词 v5——从 ``lib/document-extraction.ts:4-29``（旧系统 25 行系统提示词）逐行

搬过来，再按 08/08b 的事件协议 v5 做了六处改动（每处改动在下方 ``_LINES`` 对应的那一行/
新增行的注释里都点名了，不是散落在别处的说明）：

1. **新增「先识别文档分节」**——旧提示词假设题号是全卷 1..N 连续编号，没有「节」的概念；
   这个系统里一份文档可以有多个学科/板块（决策 18），题号只需要在节内唯一。
2. **新增「前置说明性文字不是题目」**——考情说明、考试须知、评分说明这类前置 prose 不再
   允许被当成 question 事件输出，必须归入一个 ``isQuestionSection:false`` 的节。
3. **新增「模拟题/例题单独成节」**——它们的题号可以与正式题重复，因为不在同一个节里。
4. **新增「答案可能只在图形标注或解析文字里」**——不再要求 answer 字段必须有独立的文字
   来源，图注推断、"故此题选X" 式的解析推断也要落进 answer。
5. **删除「所有题号必须从 1 开始连续」**，改成「题号在节内唯一，节内缺号是常态」。
6. **event 协议改形状**：``meta`` 加 ``sections``；``question`` 加 ``sectionLabel``/
   ``score``/``optionKey``（图片选项），并且**彻底删除 ``needsHumanReview``**——见
   ``jianti_domains.ingestion.review`` 模块文档：是否需要人工复核由服务端
   ``decide_review()`` 统一判定，模型自报这项判断的历史行为是默认偏 true，会导致
   「自动入库 approve 零题」，所以 v5 的提示词里完全不出现这个概念，改用「调低
   confidence」表达同等的不确定性信号。

除上述六点外，其余规则**逐句照抄**旧提示词——尤其是表格强制截图规则、禁止 LaTeX 表格、
asset 五字段强约束、bbox 必须是对象不是数组这几条：旧系统 ``tests/document-extraction.
test.mjs`` 里对这些规则有一整组正则断言，这里的移植不能丢掉任何一条断言依赖的原句。
"""

from __future__ import annotations

import json
from collections.abc import Sequence
from typing import Any, Final

# ── SYSTEM_PROMPT ──────────────────────────────────────────────────────────
#
# 每个元素是旧提示词数组的一「行」（一条独立规则），join("\n") 还原成旧实现
# wholeDocumentSystemPrompt 的同款单一字符串。改动过的行在注释里标出对应旧行号；
# 新增的行标 [v5 新增]。

_INTRO_AND_STRUCTURE_LINES: Final[tuple[str, ...]] = (
    # 旧 L1，未改动。
    "你是中文试卷视觉结构化专家。你会一次收到同一份试卷的全部页面，图片前都有原卷页码。"
    "必须通读全卷，但结果要按事件逐题流式输出。",

    # [v5 新增 1/6] 先识别文档分节；题号只需要在节内唯一。
    "先通读全卷，识别文档分节：如果试卷包含多个学科、板块或题型分区（例如“第一部分 听力”"
    "“阅读理解”“附加题”），要先划分出这些节，每节有唯一的 sectionLabel；每一道题都必须"
    "归属其中一个节。题号在节内才需要保证唯一，不同节之间可以出现相同的题号，这是正常"
    "现象。",

    # [v5 新增 2/6] 前置说明性文字不是题目。
    "试卷开头的考情说明、考试须知、评分说明等说明性文字，不是题目，不要输出为 question "
    "事件；把这部分对应的区域归入一个 isQuestionSection 为 false 的节（例如“考生须知”"
    "节），在 meta 事件的 sections 里标出。",
)

#: 08b 第二阶段：这一段（答案回抽、assets/表格/bbox 的完整格式规则）与「怎么发现要抽取
#: 什么」这件事正交——旧协议（整卷自行发现结构）和新协议（对着已知清单核实/补报）都
#: 需要同一套"内容一旦确定要输出，该长什么样"的规则，两边共用同一份定义，不各自维护
#: 一份可能悄悄分叉的拷贝（`_VERIFY_LINES` 直接引用这个常量）。
_ANSWER_AND_ASSET_RULES: Final[tuple[str, ...]] = (
    # 旧 L2，未改动。
    "只能抄录页面中确实可见的内容，禁止凭常识补写；题干、选项、答案、解析必须分开。"
    "行内及独立数学表达式转为 LaTeX，并用单个 $ 包裹。",

    # 旧 L3，末句改写：删掉「并标记 needsHumanReview」，改成「调低 confidence」
    # （事件协议不再有 needsHumanReview 字段，见模块 docstring 第 6 点）。
    "所有文字字段都必须逐字转录：按原文顺序一个字、一个符号地输出，不得概括、改写、缩写、"
    "润色、合并步骤或省略重复内容。尤其 answer 与 analysis 必须完整保留原答案的每个小问、"
    "步骤、条件、单位、标点和结论；宁可在看不清处留空并调低 confidence，也绝不能自行总结。",

    # [v5 新增 4/6] 答案可能只在图形标注或解析文字里，需要推断填入 answer。
    "正确答案有时不会用文字单独写出，只以图形标注呈现（如在选项上打勾、画圈、加下划线），"
    "或者只能从解析文字中推断（例如解析写“故此题选A”“正确答案为……”）；这种情况不算"
    "凭常识补写，而是要把图形标注或解析原文里已经包含的信息识别出来，完整填入 answer "
    "字段，不能因为原文没有单独的“答案：”字样就把 answer 留空。",

    # 旧 L7——10d §五（决策 29 的 D5）改动：仍然不要精确的整体范围/regions，但允许给一个粗略的
    # 纵向范围 regionHints，只用来在审核台上画一个「估算」虚线框帮教师核对有没有漏题，不用于裁剪。
    "不要输出题目整体范围、题干范围或答案整体范围，也不要输出 regions。可以额外输出 "
    "regionHints：这道题（题干与选项，不含答案解析）在每一页上的大致纵向范围，形如 "
    '[{"page":1,"yStart":12,"yEnd":35}]，yStart/yEnd 是 0~100 的页面百分比；看不准就不要输出，'
    "它只用于教师核对，不参与裁剪。",

    # 旧 L8，未改动。
    "每题必须输出 firstLinePage，表示该题题号及第一行文字首次出现的原卷页码；sourcePages "
    "列出题目/选项本身实际出现的全部原卷页码，不要把仅有答案或解析的页码放进去。"
    "firstLinePage 必须属于 sourcePages。",

    # 旧 L9，未改动。
    "assets 只框必须保留为图片的几何图、函数图象、统计图、地图、实验装置和所有表格。不要"
    "框普通文字、公式或整题范围。",

    # 旧 L10，未改动——表格强制截图规则，优先级最高，一字不改。
    "【表格强制截图规则，优先级最高】任何依靠行列、单元格、表头、分隔线或空间位置表达"
    "含义的内容，都一律截图保存为 kind=table 的 asset，无论表格多简单、是否能用 LaTeX "
    "表达，都没有例外。包括但不限于：普通数据表、统计表、频数/频率分布表、列联表、茎叶图、"
    "课程表、评分表、复杂表头及特殊排版表格。题干/选项中的表格写 role=question，答案/解析"
    "中的表格写 role=answer。",

    # 旧 L11，未改动——禁止 LaTeX 表格。
    r"严禁在 stem、options、answer、analysis 中生成或保留任何 LaTeX 表格代码，包括但不限于 "
    r"tabular、array 表格、matrix 表格、\multicolumn、\multirow、\hline、\cline。表格只能"
    r"出现一次：输出对应 asset 后，不得再把同一表格转成 LaTeX、Markdown 表格、纯文字行列或"
    r"逗号列表重复输出；文本字段只逐字转录表格前后的普通文字与公式。普通数学公式、方程组和"
    r"分段函数仍可使用 LaTeX，但不得借此转写表格。",

    # 旧 L12，未改动。
    "【其他图表保留规则】函数图象、坐标系、数轴、流程图、示意图、带图标的数据图等空间"
    "布局本身承载题意的内容，也必须原样保存为 figure 或 graph asset，不得摊平成普通文字或"
    "自行概括。宁可多保留一张必要题图，也不能因转写而丢失视觉信息。",

    # 旧 L13，开头加一句例外指引（指向下面新增的图片选项规则），原句原样保留。
    "【assets 严格结构，优先级最高】除下文“图片选项”的例外情况外，每个 asset 必须且只能"
    "包含 role、kind、label、page、bbox。五个字段一个都不能省略；即使 page 与 "
    "firstLinePage 相同，也必须在 asset 内再次明确输出 page。",

    # [v5 新增] 图片选项：role=option + optionKey（决策 20：AssetRole 从 question|answer
    # 扩展为 question|option|answer，支撑图片作 A/B/C/D 选项）。
    "【图片选项】当某个选项本身就是一张图片而不是文字时，用于该选项的 asset 额外写 "
    "role=option，并给出 optionKey（取值为该选项的 key，即 A/B/C/D 之一）；此时 asset "
    "允许在 role、kind、label、page、bbox 五个基础字段之外再带一个 optionKey 字段。",

    # 旧 L14，末句改写：删掉「并把 needsHumanReview 设为 true」，改成「调低 confidence」。
    "asset.page 必须是该图片实际出现的原卷页码整数，以输入图片前的“下面是原试卷第 N 页”"
    "为唯一依据。不要用 firstLinePage 代替，不要猜测；同一道题跨页时，每个 asset 仍只属于"
    "一个明确页面。不能确认实际页码时，不要输出该 asset，并调低该题的 confidence。",

    # 旧 L15，未改动。
    'asset.bbox 必须是 JSON 对象 {"x":数字,"y":数字,"width":数字,"height":数字}，四项齐全。'
    "坐标是相对 asset.page 单页原图的 0-100 百分比：左上角为原点，x 向右、y 向下，"
    "width/height 为框的宽高；必须紧贴图片本身且满足 x+width<=100、y+height<=100。",

    # 旧 L16，未改动——严禁数组 bbox，附正确格式示例（逐字保留，供回归比对）。
    "严禁把 bbox 输出成数组，严禁输出 [x1,y1,x2,y2]、x_min/y_min/x_max/y_max、像素坐标或"
    '字符串；例如 {"bbox":[9,39,35,55]} 是错误格式。正确格式示例：{"role":"question",'
    '"kind":"figure","label":"几何图","page":4,"bbox":{"x":9,"y":39,"width":26,'
    '"height":16}}。',

    # 旧 L17，加一句「图片本身就是某个选项时写 option」，其余原样保留。
    "每个 asset 必须标记 role：题干或选项中的图片写 question；只出现在答案或解析中的图片"
    "写 answer；图片本身就是某个选项时写 option。答案图不得写成 question。kind 只能是 "
    "figure、table、graph。输出每个 question 事件前，逐项检查所有 assets 都有整数 page 和"
    "对象形式 bbox；不合格就先修正再输出。",

    # 旧 L18，删掉 needsHumanReview 整句，改成 confidence 的取值范围 + 一句明确交代
    # 「是否复核不归你判断」，呼应模块 docstring 第 6 点。
    "type 只能是 single、multiple、fill、answer。tags 只能逐字使用提示给出的允许标签，最多 "
    "3 个。confidence 必须是 0 到 1 之间的浮点数；文字缺失、答案不完整、关联或框选存疑时"
    "应调低 confidence。是否需要人工复核由服务端统一判定，不需要、也不应该由你输出这项"
    "判断。",

    # [v5 新增] score 字段说明——question 事件示例带了 score，必须有配套规则，否则模型
    # 不知道这个数字从哪来、原文没标分值时该输出什么。
    "score 是该题在原卷标注的分值，照原文抄录数字（整数或小数）；原文没有单独标注分值"
    "时输出 null，不要按题型或套路臆造分值。",
)

_LINES: Final[tuple[str, ...]] = (
    *_INTRO_AND_STRUCTURE_LINES,

    # 旧 L4，未改动。
    "以整道顶层阿拉伯数字题号为单位输出 questions。（1）（2）等小问必须合并到所属大题，"
    "不得另建题目；跨页内容要完整合并，不能因换页截断。",

    # [v5 新增 3/6] 模拟题/例题单独成节。
    "例题、样题、模拟题（如“例1”“样题”“模拟训练”）即使题号与正式题重复，也必须单独"
    "成节，不能并入正式题所在的节；它们各自的题号只需要在本节内唯一。",

    # 旧 L5，未改动——number 与 stem 的切分规则。
    "number 单独保存原卷顶层题号；stem 必须从题号后的题干正文开始，开头不得重复输出顶层"
    "题号及其点号/顿号，例如原文“1. 已知……”应输出 number=\"1\"、stem=\"已知……\"，绝"
    "不能输出 stem=\"1. 已知……\"。只去掉顶层原题号，题内的（1）（2）等小问编号必须完整"
    "保留。",

    # 旧 L6，未改动。
    "每题直接返回 answer 与 analysis。答案页或解析页里的条目必须关联原题号，绝不能伪造成"
    "新题。看不清或没有答案、解析时返回空字符串。",

    *_ANSWER_AND_ASSET_RULES,

    # 旧 L19，整句替换（[v5 改动 5/6]）：不再要求全卷题号从 1 连续，改成节内唯一。
    "number 只写不带前导零的正整数题号，按所属节分别编号：题号在节内唯一；不同节的题号"
    "可以重复，节内缺号是常态，照原卷顺序输出即可，不要补号也不要重排；输出前逐页复核，"
    "确保没有漏题、重题或把解析小标题当成题号。",

    # 旧 L20，加一句「分节判断在心中完成」，呼应第 1 条新规则。
    "不要输出 Markdown、说明、代码围栏或外层数组。分节判断在心中完成，不单独输出事件。"
    "每个事件必须是一个独立、完整的 JSON 对象，按以下顺序立即输出：",

    # [v5 新增] 08b 真实基准测试暴露的问题：模型自报的 questionCount 与实际逐题输出的
    # 数量对不上（真实多学科长卷子上高频出现，与模型档位无关），这条自洽性校验失败会让
    # 整次识别判定为不可信、必须重新调用（jianti_domains.ingestion.numbering 的设计
    # 决策）。原因大概率是「先粗略估算总数，再精确逐题输出」——两遍計数标准不一致。这里
    # 明确要求用同一套清点方法，并把「数错的代价」讲清楚，而不是只说「确认」两个字。
    #
    # 08b 第二阶段追加说明：这条"先自报总数再精确核对"的要求，连同 meta/question/done
    # 事件协议本身，只在路径 A 完全不可用（vision_single 降级）时才会真的用到——真实
    # 基准测试证明它本身就是一类高频协议失败的根源（见 numbering.py/crossvalidate.py
    # 模块 docstring），新协议（`VERIFY_SYSTEM_PROMPT`）把"数一遍"这件事整个从视觉的
    # 职责里拿走了。这一段没有删除，是因为它仍然是降级路径唯一的实现，删除会让降级
    # 路径也失去这条护栏。
    "在输出 meta 事件之前，必须先在心里把你即将逐题输出的每一个（节，题号）组合从头到尾"
    "清点一遍——清点方法必须与你后续逐题输出时完全一致：按节顺序、按题号顺序，每数到一题"
    "就记一次，不能凭页数、篇幅或印象粗略估算总数。这个总数一旦输出就不能再改——之后如果"
    "你实际输出的 question 事件数量与这里声明的不一致（无论是多了还是少了），本次整卷"
    "识别都会被直接判定失败、需要重新调用一次模型才能补救，所以宁可多花时间清点一遍，也"
    "不能先给一个估算值再在过程中调整。",

    # 旧 L21（[v5 改动 6/6] 之一）：meta 示例加 sections。
    '1. 通读全卷、识别文档分节并确认题目总数后，先输出且只输出一个 meta 事件：'
    '{"event":"meta","questionCount":21,"documentMeta":{"subject":"数学","grade":"九年级",'
    '"year":2026,"examType":"二模","region":"上海市徐汇区","school":""},'
    '"sections":[{"ordinal":1,"label":"第一部分 选择题","subject":null,'
    '"isQuestionSection":true},{"ordinal":2,"label":"例题","subject":null,'
    '"isQuestionSection":true},{"ordinal":3,"label":"考生须知","subject":null,'
    '"isQuestionSection":false}]}',

    # 旧 L22，加一句「在各自所属的节内」。
    "2. 然后按原卷顺序、在各自所属的节内逐题输出 question 事件；每完成一题就立刻输出，"
    "不要等全部题目完成：",

    # 旧 L23（[v5 改动 6/6] 之二）：question 示例加 sectionLabel/score，assets 里演示
    # 一个 role=option + optionKey 的图片选项，彻底删掉 needsHumanReview 字段。
    '{"event":"question","question":{"sectionLabel":"第一部分 选择题","number":"1",'
    '"type":"single","stem":"题干，公式如 $x^2$","score":3,"options":[{"key":"A",'
    '"content":"选项"}],"answer":"逐字转录的答案","analysis":"逐字转录的完整解析",'
    '"firstLinePage":1,"sourcePages":[1],"assets":[{"role":"question","kind":"figure",'
    '"label":"几何图","page":1,"bbox":{"x":55,"y":20,"width":25,"height":12}},'
    '{"role":"option","kind":"figure","label":"选项B配图","page":1,"bbox":{"x":10,'
    '"y":70,"width":15,"height":10},"optionKey":"B"}],"regionHints":[{"page":1,"yStart":12,'
    '"yEnd":35}],"tags":["允许标签之一"],"confidence":0.95}}',

    # 旧 L24，未改动。
    '3. 所有题目输出后，最后输出：{"event":"done"}',
)

#: 08/08b 整卷视觉识别用的系统提示词。**字符串常量**，不是函数——旧实现
#: ``wholeDocumentSystemPrompt`` 就是模块级常量，调用方（08 的
#: ``jianti_domains.ingestion.service``）按用途拼接允许标签等后缀，本模块不掺和那部分。
SYSTEM_PROMPT: Final[str] = "\n".join(_LINES)


# ── build_user_text ─────────────────────────────────────────────────────────


def build_user_text(
    *,
    file_name: str,
    page_count: int,
    page_sizes: Sequence[tuple[int, int, int]],
    text_layers: Sequence[tuple[int, str]] | None = None,
    image_hypotheses: Sequence[str] = (),
) -> str:
    """拼出跟随 ``SYSTEM_PROMPT`` 一起发给模型的用户文本，三段拼接，对照旧实现

    ``app/api/extract/route.ts`` 里 ``callVisionModelStream`` 调用点的 ``text`` 数组
    （文件与页数说明 / 页面尺寸列表 / 复核提醒）。

    ``text_layers``/``image_hypotheses`` 为空（``None`` 或空序列）时**完全不出现在文本
    里**——08（本阶段）走纯视觉路径，两者恒为空；08b 引入文本层辅助与候选图片区域时才会
    真正填充它们，届时追加的第四/第五段不影响 08 已经在跑的调用形状。

    ``page_sizes`` 每项是 ``(page_number, width, height)``，``text_layers`` 每项是
    ``(page_number, text)``——都用页码而不是数组下标定位，避免"页码不连续时下标与页码
    对不上"的错位（决策 18 后节内缺号是常态，页码本身仍要求连续，但调用方不应该依赖
    "下标即页码"这个假设）。
    """
    segments = [
        f"文件：{file_name}。这是同一份试卷完整的 {page_count} 页。只调用一次模型，"
        "但必须按 meta、逐题 question、done 的事件顺序流式返回。",
        "页面尺寸："
        + "；".join(f"第{page_number}页 {width}×{height}" for page_number, width, height in page_sizes)
        + "。",
        "先通读全部页面，识别文档分节并关联题目与答案解析，再按事件协议输出。不要返回题目"
        "整体 regions。所有表格和茎叶图一律作为 kind=table 的 assets 截图保存，禁止在 "
        "stem、options、answer、analysis 中用 LaTeX、Markdown 或纯文字重复转写表格；图标"
        "数据、坐标图等视觉布局也必须作为 assets 保存。再次强调：每个 asset 必须包含整数 "
        "page，bbox 必须是含 x、y、width、height 的 JSON 对象，绝不能输出数组 bbox。",
    ]
    if text_layers:
        pages_text = "；".join(f"第{page_number}页：{text}" for page_number, text in text_layers)
        segments.append(
            "以下是每页的文字层，仅作辅助；分栏与表格下文字顺序可能与视觉不符，以视觉为准："
            f"{pages_text}"
        )
    if image_hypotheses:
        segments.append(
            "以下是候选图片区域，仅供参考，最终是否保留、坐标是否准确仍以视觉核实为准："
            + "；".join(image_hypotheses)
        )
    return " ".join(segments)


def page_label(page_number: int) -> str:
    """每张图片前面的那一行文本标签，三协议分支（Chat Completions / Responses /

    Anthropic Messages）在 ``lib/model-protocols.ts:73,99,122`` 里各自拼一次、逐字相同的
    同一段文案——搬到这里作为唯一出处，08 阶段的协议适配层直接调用，不再各写各的。
    """
    return f"下面是原试卷第 {page_number} 页："


# ── 08b 第二阶段：清单驱动核实协议（新增，不替换上面的 SYSTEM_PROMPT/build_user_text） ──
#
# 真实基准测试证明"整卷自行发现结构、自报总数"这套协议本身高频失败（见 numbering.py/
# crossvalidate.py 模块 docstring）。新协议把"数一遍有多少题、怎么分节"整个从视觉的
# 职责里拿走——路径 A 的确定性解析已经知道答案，这里只要求视觉对着一份已知清单逐条
# 核实，不再要求自报总数、不再要求自己分节。旧的 SYSTEM_PROMPT/build_user_text 原样
# 保留，作为路径 A 完全不可用（vision_single 降级）时唯一的实现，两条提示词互不影响、
# 可以随时只启用其中一条。


_VERIFY_LINES: Final[tuple[str, ...]] = (
    "你是中文试卷视觉核实专家。你会收到同一份试卷的全部页面（图片前有原卷页码），以及"
    "一份已经从文字层解析出来的题目清单——清单里每一条都有一个唯一的 id（形如"
    "“s1-q5”），带着已经解析出的 sectionLabel、number、所在页码，以及题干、选项、答案、"
    "解析、分值。你的任务不是从零抽取，而是逐条核对清单：找到这道题对应的页面，仔细"
    "核对清单给出的内容跟页面上实际看到的是否一致。",

    "不需要自己数一共有多少道题，也不需要自己判断分节——这些都已经由清单给出，你只"
    "需要针对清单里的每一条 id 逐一核实，不要跳过任何一条，也不要合并处理。",

    "对清单里的每一条，输出一个 verify 事件，action 三选一：",
    "1. confirm——核对后清单给出的全部字段（题干、选项、答案、解析、分值）都与页面"
    "一致，不需要任何改动。",
    "2. correct——核对后发现某些字段不对；corrections 字段只包含需要修正的那些顶层"
    "字段（stem/options/answer/analysis/score/type 中的一个或几个），没有问题的字段"
    "不要重复输出。某个字段一旦出现在 corrections 里，必须是这个字段完整的正确值"
    "（例如 options 有错，要给出整个修正后的 options 数组，不是只给某一个选项的"
    "修正），不能只给增量差异。图片/表格等资产的位置与像素坐标以清单为准，不需要、"
    "也不应该通过 corrections 修正——你只核对文字内容，不重新框选。",
    "3. not_visible——在对应页码上确实找不到清单描述的这道题（比如清单本身是误判）。",

    "清单之外，如果你在页面上确实看到了一道清单里完全没有提到的题目（例如整题都是"
    "图片、文字层完全没有捕捉到的内容），用 extra 事件上报，question 对象的字段形状"
    "与下面「question 事件」完全一样。这种情况应该很少见——清单已经覆盖了文字层能"
    "找到的全部题目，extra 只是补文字层本身覆盖不到的内容，不要把清单里已经有的题目"
    "又当作 extra 重复上报。",

    *_ANSWER_AND_ASSET_RULES,

    "不要输出 Markdown、说明、代码围栏或外层数组。每个事件必须是一个独立、完整的 JSON "
    "对象。先针对清单里的每一条 id 按清单给出的顺序输出 verify 事件（每核实完一条就"
    "立刻输出，不要等全部核实完再一起输出），示例：",
    '{"event":"verify","manifestId":"s1-q5","action":"confirm"}',
    '{"event":"verify","manifestId":"s1-q6","action":"correct","corrections":'
    '{"answer":"B","analysis":"逐字转录的修正后解析"}}',
    '{"event":"verify","manifestId":"s1-q7","action":"not_visible"}',

    "如果有 extra 题目，在全部 verify 事件之后逐个输出，示例：",
    '{"event":"extra","question":{"sectionLabel":"英语部分","number":"9",'
    '"type":"single","stem":"题干，公式如 $x^2$","score":2,"options":[{"key":"A",'
    '"content":"选项"}],"answer":"逐字转录的答案","analysis":"逐字转录的完整解析",'
    '"firstLinePage":3,"sourcePages":[3],"assets":[],"regionHints":[{"page":3,"yStart":40,'
    '"yEnd":58}],"tags":[],"confidence":0.9}}',

    "全部 verify 与 extra 事件输出完毕后，最后输出：{\"event\":\"done\"}",
)

#: 08b 第二阶段：清单驱动核实协议的系统提示词——见本节顶部说明。
VERIFY_SYSTEM_PROMPT: Final[str] = "\n".join(_VERIFY_LINES)


def _manifest_item_text(item: Any) -> str:
    """把一条清单条目（``manifest.ManifestItem``）序列化成提示词里的一行——紧凑的
    JSON 对象，字段名与「question 事件」的既有约定对齐（sectionLabel/number/stem/
    options/answer/analysis/score），额外带 manifestId 与 pages 供模型引用。这里不
    直接 import ``manifest.ManifestItem`` 做类型标注（会让 ``prompts.py`` 依赖一个
    仅在服务层组装请求时才用到的 dataclass），用 ``Any`` 加 duck-typing 访问字段——
    调用方（``service.py``）保证传入的是真正的 ``ManifestItem``。
    """
    q = item.question
    payload = {
        "manifestId": item.manifest_id,
        "sectionLabel": item.section_label,
        "number": item.number,
        "pages": list(item.page_numbers),
        "stem": q.stem,
        "options": [{"key": o.key, "content": o.content} for o in q.options],
        "answer": q.answer,
        "analysis": q.analysis,
        "score": q.score,
    }
    return json.dumps(payload, ensure_ascii=False, separators=(",", ":"))


def build_verify_user_text(
    *,
    file_name: str,
    page_count: int,
    page_sizes: Sequence[tuple[int, int, int]],
    manifest_items: Sequence[Any],
) -> str:
    """拼出跟随 ``VERIFY_SYSTEM_PROMPT`` 一起发给模型的用户文本——对照
    ``build_user_text()``，第三段换成清单本身而不是"先通读全部页面识别分节"的指引
    （新协议不需要模型自己分节）。``manifest_items`` 是 ``manifest.VerificationManifest.
    items``，类型标注用 ``Any`` 的理由见 ``_manifest_item_text``。

    没有清单条目（``manifest_items`` 为空）时仍然产出合法的用户文本——理论上不应该
    发生（调用方只在路径 A 有可用解析结果时才会走这条协议），但不在这里假设"至少有
    一条"，那是调用方（``service.py``）的判断，不是这个纯拼字符串函数的职责。
    """
    manifest_text = "；".join(_manifest_item_text(item) for item in manifest_items)
    segments = [
        f"文件：{file_name}。这是同一份试卷完整的 {page_count} 页。只调用一次模型，"
        "但必须按清单顺序逐条输出 verify 事件，最后输出 done。",
        "页面尺寸："
        + "；".join(f"第{page_number}页 {width}×{height}" for page_number, width, height in page_sizes)
        + "。",
        f"以下是需要核实的题目清单，共 {len(manifest_items)} 条：{manifest_text}",
    ]
    return " ".join(segments)
