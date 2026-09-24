"""08b 共用的「解析结果」形状：模型一次识题调用产出的原始事件流，落成这几个值对象。

这是 08（本阶段，单路视觉识别）与 08b（双路解析 + 交叉校验）共用的中间表示——08 的
worker 把 vision 模型的 meta/question/done 事件流解析进 ``ParseResult``，直接以
``ExtractionAgreement.VISION_SINGLE`` 送进 ``review.decide_review()``；08b 接管后，
文本层与视觉两条路径各自产出一个 ``ParseResult``，交叉比较后再决定 agreement。

全部 ``@dataclass(frozen=True, slots=True)``——与 ``model_calls.py``/``ports.py`` 的既有
惯例一致：不可变值对象，零 IO，不需要 pydantic 的校验/序列化能力。

## 两条硬约束（本任务的验收前提，见 task-4 brief）

1. ``ParsedImage`` **只有一种坐标系：0-100 百分比、原点左上**。08b 文档里出现的
   「pt，原点左下」是路径 A（PDF 内嵌 XObject）在浏览器侧读到的原始页面单位，必须在那一侧
   换算成百分比后才能装进这个 dataclass——绝不能在这里放第二套坐标系字段，否则某处漏转换
   会在题图裁剪时静默错位，且没有任何类型检查能发现。``native_width``/``native_height``
   只存图片本身的像素出处（供裁剪时选择合适的源分辨率），不是坐标单位。
2. ``ParseResult.sections`` 是 ``tuple[ParsedSection, ...]``，不是 08b 草案早期版本写的
   ``list[str]``——``document_sections``（见 ``jianti_domains.ingestion.integrity.
   SectionIntegrity``）需要 ``ordinal``/``subject``/``is_question_section``/
   ``page_from``/``page_to``，一个裸字符串列表装不下这些字段。

``ParsedQuestion``/``ParseResult`` 的字段全部**没有默认值**——每次构造都必须显式给出完整
形状，测试专用的「最小合法单选题」默认值由 ``tests/unit/_extraction_factories.py::
parsed_question()`` 提供，不下沉进 dataclass 本身（那样会让"哪些字段其实可以留空"这个
业务判断悄悄溜进一个到处能 import 的模块）。
"""

from __future__ import annotations

from dataclasses import dataclass

from jianti_domains.enums import (
    AnswerSource,
    AssetKind,
    AssetRole,
    ContentKind,
    ExtractionVariantSource,
    QuestionType,
)


@dataclass(frozen=True, slots=True)
class ParsedOption:
    """单个选项。``image_ref`` 非空时表示这是一个图片选项——指向同一题 ``images`` 列表里

    ``role_hint=AssetRole.OPTION`` 且 ``option_key`` 等于本选项 ``key`` 的那个
    ``ParsedImage.image_id``；此时 ``content`` 通常是空串（选项本身没有文字）。
    """

    key: str
    content: str = ""
    image_ref: str | None = None


@dataclass(frozen=True, slots=True)
class ParsedImage:
    """一个 asset（题图/表格/图片选项……）的解析结果。

    ``x``/``y``/``width``/``height`` 恒为 0-100 的百分比，原点左上，x 向右、y 向下——
    与旧提示词 ``asset.bbox`` 的约定完全一致，模块顶部的硬约束 1 详细说明了为什么不允许
    第二套坐标系。``native_width``/``native_height`` 是该图片来源（PDF 页面渲染或
    XObject 提取）的像素尺寸，供裁剪时挑选合适分辨率的源图，与坐标系无关，可以为 ``None``
    （尚未确定来源时）。``kind`` 是 figure/table/graph 分类，``label`` 是简短的中文说明
    （如「几何图」「选项B配图」）——``SYSTEM_PROMPT`` 的五字段强约束（role、kind、label、
    page、bbox）要求模型对每个 asset 都输出这两个字段，``jianti_adapters.db.models.bank.
    QuestionAsset`` 的 ``kind``/``label`` 列都是 NOT NULL，落库前必须由这里的字段带出模型
    的原始输出，否则会静默丢失（``kind`` 误判、``label`` 全部退化成默认值「题图」）。两个
    字段都保持 Optional——与 ``role_hint`` 同样的处理：尚未规整的原始解析结果不保证已经
    填充，交给后续（08b）落库前的校验层去强制非空。
    """

    image_id: str
    page_number: int
    x: float
    y: float
    width: float
    height: float
    native_width: int | None = None
    native_height: int | None = None
    role_hint: AssetRole | None = None
    option_key: str | None = None
    kind: AssetKind | None = None
    label: str | None = None


@dataclass(frozen=True, slots=True)
class ParsedSection:
    """文档分节——一个学科/板块，或一个「非题目」的说明性区域（``is_question_section=False``）。

    ``ordinal`` 是节在文档里出现的顺序（从 1 开始），不是数据库主键；``page_from``/
    ``page_to`` 是可选的节所跨页码范围，模型无法确定时留 ``None``，由后续人工审核或
    ``jianti_domains.ingestion.integrity`` 侧的落库逻辑补全。
    """

    ordinal: int
    label: str
    subject: str | None = None
    is_question_section: bool = True
    page_from: int | None = None
    page_to: int | None = None


@dataclass(frozen=True, slots=True)
class ParsedDocumentMeta:
    """meta 事件里 ``documentMeta`` 的解析结果，逐字段对应旧提示词的同名 JSON 键。"""

    subject: str | None = None
    grade: str | None = None
    year: int | None = None
    exam_type: str | None = None
    region: str | None = None
    school: str | None = None
    content_kind: ContentKind | None = None


@dataclass(frozen=True, slots=True)
class ParsedQuestion:
    """一道题的解析结果——question 事件里 ``question`` 对象的落地形状。

    没有 ``needs_human_review`` 字段——那是 ``review.decide_review()`` 的**输出**，不是
    解析阶段的输入。模型自报的复核标记默认偏向 true，会导致「自动入库 approve 零题」
    （见 ``review.py`` 顶部说明），所以整条解析管线从提示词到这个 dataclass 都不接受
    模型自己判断是否需要人工复核这件事。

    ``answer_source`` 只有路径 A（文本层解析）会填出 ``INFERRED``——「正确答案:」在文字层
    经常是空的，答案要从解析文字里用「故此题选A」这类句式回抽出来（见 08b 文档 §3.4）；
    这种回抽出的答案在交叉校验里权重低于直接读到的文字/图形标注。视觉路径（08 单路，或
    08b 双路里的路径 B）恒传 ``None``——视觉要么直接读到明确的文字/图形标注答案，要么根本
    没有这个「文本回抽」步骤，``None`` 与 ``ORIGINAL`` 是两个不同的意思，不能用
    ``ORIGINAL`` 兜底：``ORIGINAL`` 特指路径 A 里"正常读到、没有走回抽"的答案，与"这条
    路径根本不产生这个信号"的视觉路径不是一回事。
    """

    section_label: str
    number: str
    type: QuestionType
    stem: str
    options: tuple[ParsedOption, ...]
    answer: str
    analysis: str
    score: float | None
    page_number: int
    source_pages: tuple[int, ...]
    images: tuple[ParsedImage, ...]
    tags: tuple[str, ...]
    confidence: float
    answer_source: AnswerSource | None


@dataclass(frozen=True, slots=True)
class ParseResult:
    """一条解析路径（文本层或视觉）在一份文档上的完整输出。

    ``source`` 标记这是哪条路径产出的（决策 17：文本层解析 vs. 视觉解析），08b 用它来把
    两条路径各自的 ``ParseResult`` 配对后计算 ``ExtractionAgreement``；本阶段（08）只有
    视觉一条路径，恒为 ``ExtractionVariantSource.VISION``。

    ``sections`` 是 ``tuple[ParsedSection, ...]`` 而不是裸字符串列表——见模块顶部硬约束 2。

    ``content_kind`` 是 ``ContentKind | None``，不像 08b 草案最初设想的那样是必填字段：
    判定文档是 with_answers/questions_only/answers_only 需要路径 A 的全文文字 + 题目数
    （``jianti_domains.ingestion.doc_kind.detect_content_kind()``），这是一个**跨路径**
    的判定，不是任何一条单独路径自己能确定的事——路径 A 上传时不知道视觉会不会看出更多
    题目，视觉侧目前也没有专门的信号来源（v5 协议没有 contentKind 字段）。真正落库到
    ``documents.content_kind`` 的值由服务层调用 ``detect_content_kind()`` 单独算出，
    不读这个字段；这里留着只是为了这个 dataclass 描述"一条路径的完整输出"这句话本身
    仍然成立——不强制每条路径都要对一个自己判断不了的问题给出答案。
    """

    source: ExtractionVariantSource
    content_kind: ContentKind | None
    sections: tuple[ParsedSection, ...]
    questions: tuple[ParsedQuestion, ...]
