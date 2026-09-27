"""文档审核就绪判定（reviewReady）。

从 lib/document-integrity.ts 移植。零 IO——不碰 sqlalchemy，只接收上游（adapters 层，从
document_integrity / document_section_integrity 两个视图读出）已经取好的原始集合，在这里
做纯粹的集合运算与判定。这样才能满足 backend/tests/CLAUDE.md 的「unit/ 必须断网可跑」。

决策 18（docs/rebuild/00-ROADMAP.md）改变了旧实现的判定范围：题号不再要求全卷 1..N 连续，
而是按 document_sections 分节各自连续；节内缺号只提示（``section_gaps``），不阻断
``review_ready``。这条变化体现为：旧实现里 missingQuestionNumbers 参与 questionsComplete
判定，这里改成一个独立的、不参与 review_ready 的 warnings 通道。
"""

from __future__ import annotations

import re
from collections.abc import Sequence
from dataclasses import dataclass, field
from enum import StrEnum
from typing import Final
from uuid import UUID

_QUESTION_NUMBER_RE: Final = re.compile(r"^[1-9]\d*$")

# JS 的 Number() 对字符串做的宽松数值解析：允许前导/尾随空白、可选正负号、
# 小数、指数记法；不允许 Python 独有的下划线数字分隔符（"1_0"）。
_JS_NUMERIC_RE: Final = re.compile(r"^[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?$")


def is_valid_question_number(value: str) -> bool:
    """题号必须是从 1 开始、无前导零的十进制整数字符串。"""
    return bool(_QUESTION_NUMBER_RE.match(value))


def _js_number(value: int | float | str) -> float | None:
    """等价于 JS 的 ``Number(value)``：空串 → 0，非数字 → NaN（此处用 None 表示）。

    不能用 Python 的 ``int()``——它对 ``"3.5"`` 抛异常，而 JS 的 ``Number("3.5")`` 是
    合法的 3.5（随后被“必须是整数”的过滤器挡掉，语义上等价于丢弃，但走的是不同分支）。
    也不能用裸 ``float()``——Python 接受下划线数字分隔符（``float("1_0") == 10.0``），
    JS 的 ``Number("1_0")`` 是 ``NaN``。
    """
    if isinstance(value, bool):
        return None
    if isinstance(value, (int, float)):
        return float(value)
    text = value.strip()
    if not text:
        return 0.0
    if not _JS_NUMERIC_RE.match(text):
        return None
    return float(text)


def missing_positive_numbers(
    values: list[int] | list[str] | list[int | str],
    expected_maximum: int | None = None,
) -> list[int]:
    """照搬 lib/document-integrity.ts 的 ``missingPositiveNumbers``。

    决策 18 起按【节】分别调用一次（题号）；页码仍按整份文档调用一次
    （``expected_maximum=page_count``）。

    ``expected_maximum`` 用的是 JS 的 ``??``（nullish）语义，不是 ``||``——
    传入 ``0`` 时必须原样生效（结果恒为 ``[]``），而不是回退到"取值里的最大值"。
    """
    present: set[int] = set()
    for raw in values:
        parsed = _js_number(raw)
        if parsed is not None and parsed > 0 and parsed.is_integer():
            present.add(int(parsed))
    maximum = expected_maximum if expected_maximum is not None else (max(present) if present else 0)
    return [n for n in range(1, maximum + 1) if n not in present]


def split_question_numbers(
    numbers: Sequence[str],
) -> tuple[tuple[int, ...], tuple[str, ...]]:
    """把某一节的原始题号分成「合法整数」与「非法」两组，供 ``build_integrity`` 拼装。

    ``document_section_integrity`` 视图里的 ``numbers``/``invalid_numbers`` 两列就是按
    ``is_valid_question_number`` 这一条规则切的（视图侧是 ``~ '^[1-9][0-9]*$'`` 正则）——
    这个函数是 ORM 组装路径上的同一条判据，两边同源，不会漂移。视图在 PostgreSQL 专属，
    api 层的测试跑在 SQLite 上（视图不可用），所以 ORM 组装是必需的。
    """
    valid: list[int] = []
    invalid: list[str] = []
    for number in numbers:
        if is_valid_question_number(number):
            valid.append(int(number))
        else:
            invalid.append(number)
    return tuple(valid), tuple(invalid)


class IntegrityCode(StrEnum):
    """审核阻断原因的错误码。取代旧实现 integrityError() 里的中文文案——

    backend/CLAUDE.md 硬规则：「禁止用错误消息文案做正则匹配来决定状态码」。
    顺序即优先级：与 lib/document-integrity.ts:69-75 的 if/else 链逐条对应。
    """

    MISSING_PAGES = "missing_pages"
    UNEXPECTED_PAGES = "unexpected_pages"
    INCOMPLETE_PAGES = "incomplete_pages"
    INVALID_QUESTION_NUMBERS = "invalid_question_numbers"
    NO_QUESTIONS = "no_questions"
    #: docs/rebuild/10e §2.3（决策 33）：还有 ``pending`` 的待绑定图片。优先级最低——前五档是
    #: 「这份卷子本身不完整」，这一档是「教师还有图没处理」，修完前面的才轮到它。
    PENDING_IMAGES = "pending_images"


@dataclass(frozen=True, slots=True)
class IntegrityFailure:
    """阻断审核的原因，附带触发它的具体编号，供审核页展示。"""

    code: IntegrityCode
    numbers: tuple[int, ...] | tuple[str, ...] = ()


@dataclass(frozen=True, slots=True)
class IntegrityWarning:
    """不阻断审核，仅提示教师确认（决策 18：节内缺号）。"""

    section_id: UUID | None
    missing_numbers: tuple[int, ...]


@dataclass(frozen=True, slots=True)
class SectionIntegrity:
    """一个 document_sections 行的题号事实，来自 document_section_integrity 视图。"""

    section_id: UUID | None
    ordinal: int
    label: str
    is_question_section: bool
    numbers: tuple[int, ...] = field(default=())
    invalid_numbers: tuple[str, ...] = field(default=())

    @property
    def missing_numbers(self) -> tuple[int, ...]:
        """本节内的缺号——节内连续性判定用，不看跨节题号。"""
        return tuple(missing_positive_numbers(list(self.numbers)))


@dataclass(frozen=True, slots=True)
class PendingImage:
    """一张还没处理的待绑定图片（``document_images.status = pending``，docs/rebuild/10e §2.3）。"""

    id: UUID
    page_number: int


@dataclass(frozen=True, slots=True)
class DocumentIntegrity:
    """一份文档的审核就绪事实。字段是原始集合，派生量一律是 property——

    这样单测直接构造的对象与适配层从视图查出来拼装的对象形状完全一致，不存在
    「测试和生产用了不同结构」的偏差。
    """

    document_id: UUID
    tenant_id: UUID
    page_count: int
    stored_page_numbers: tuple[int, ...] = field(default=())
    complete_page_numbers: tuple[int, ...] = field(default=())
    sections: tuple[SectionIntegrity, ...] = field(default=())
    #: 10e：待绑定图片里还是 ``pending`` 的那些（按页码、id 排好序）。
    pending_images: tuple[PendingImage, ...] = field(default=())

    @property
    def missing_page_numbers(self) -> tuple[int, ...]:
        return tuple(missing_positive_numbers(list(self.stored_page_numbers), self.page_count))

    @property
    def unexpected_page_numbers(self) -> tuple[int, ...]:
        return tuple(
            n for n in self.stored_page_numbers if n < 1 or n > self.page_count
        )

    @property
    def incomplete_page_numbers(self) -> tuple[int, ...]:
        complete = set(self.complete_page_numbers)
        return tuple(
            n
            for n in self.stored_page_numbers
            if 1 <= n <= self.page_count and n not in complete
        )

    @property
    def pages_ok(self) -> bool:
        return (
            self.page_count > 0
            and len(self.stored_page_numbers) == self.page_count
            and not self.missing_page_numbers
            and not self.unexpected_page_numbers
            and not self.incomplete_page_numbers
        )

    @property
    def question_sections(self) -> tuple[SectionIntegrity, ...]:
        """跳过非题目节（如「考情汇总」），它们本就不该参与题号统计。"""
        return tuple(s for s in self.sections if s.is_question_section)

    @property
    def question_count(self) -> int:
        return sum(len(s.numbers) for s in self.question_sections)

    @property
    def invalid_number_count(self) -> int:
        return sum(len(s.invalid_numbers) for s in self.question_sections)

    @property
    def questions_ok(self) -> bool:
        """节内缺号不参与判定（决策 18）——只看「有题」和「题号都合法」。"""
        return self.question_count > 0 and self.invalid_number_count == 0

    @property
    def images_ok(self) -> bool:
        """10e（决策 33）：没有 ``pending`` 的待绑定图片。"""
        return not self.pending_images


def build_integrity(
    *,
    document_id: UUID,
    tenant_id: UUID,
    page_count: int,
    sections: Sequence[SectionIntegrity] = (),
    stored_page_numbers: Sequence[int] = (),
    complete_page_numbers: Sequence[int] = (),
    pending_images: Sequence[PendingImage] = (),
) -> DocumentIntegrity:
    """从上游取好的**纯值**组装 ``DocumentIntegrity``——``GET /documents/{id}/sections``

    与 ``GET /documents/{id}/review`` 共用这一处组装，后续的 approve 端点也要同一份输入。

    为什么需要这个函数：真正的 ``document_integrity``/``document_section_integrity`` 两个
    视图是 PostgreSQL 专属（``LATERAL``/``array_agg``/正则 cast），api 层的测试跑在 SQLite
    上根本用不到它们；ORM 组装因此是必需的，而它必须只有一份实现——``section_gaps()`` /
    ``review_ready()`` / ``integrity_failure()`` 的语义都建立在 ``DocumentIntegrity`` 的形状
    上，两处各拼一半必然漂移。

    参数故意全是普通值（UUID / int / 已经切好的 ``SectionIntegrity`` 序列），不碰 ORM，
    因此 ``tests/unit/`` 能直接构造调用它。``stored_page_numbers``/``complete_page_numbers``
    的语义与 ``load_integrity()``（adapters 走视图的那条路）完全一致：前者是 ``pages`` 行里
    的页码，后者是 ``extraction_runs`` 中 ``status='complete'`` 的页码集合。``pending_images``
    （10e）是 ``document_images`` 里 ``status='pending'`` 的行，这里按 (页码, id) 排一次序，调用方
    不用管顺序。
    """
    return DocumentIntegrity(
        document_id=document_id,
        tenant_id=tenant_id,
        page_count=page_count,
        stored_page_numbers=tuple(stored_page_numbers),
        complete_page_numbers=tuple(complete_page_numbers),
        sections=tuple(sections),
        pending_images=tuple(sorted(pending_images, key=lambda image: (image.page_number, str(image.id)))),
    )


def review_ready(integrity: DocumentIntegrity) -> bool:
    """docs/rebuild/04 §4.3：页码连续、每节题号合法、至少一题，即可离开审核状态。

    节内缺号只是警告（见 ``section_gaps``），不参与这里的判定——这正是决策 18
    相对旧系统 lib/document-integrity.ts 的 reviewReady 放宽的地方。10e（决策 33）再加一条：
    没有 ``pending`` 的待绑定图片。
    """
    return integrity.pages_ok and integrity.questions_ok and integrity.images_ok


def section_gaps(integrity: DocumentIntegrity) -> dict[UUID | None, list[int]]:
    """每个题目节内的缺号，供审核页提示用，不参与 review_ready 判定。"""
    return {
        section.section_id: list(section.missing_numbers)
        for section in integrity.question_sections
        if section.missing_numbers
    }


def integrity_failure(integrity: DocumentIntegrity) -> IntegrityFailure | None:
    """review_ready 为 False 时，返回排第一位的阻断原因（旧实现的 if/else 优先级链）。

    返回 None 表示 review_ready 为 True——调用方不应该在那种情况下调这个函数，
    但为了不需要外部先查一次 review_ready，这里也正确地返回 None。
    """
    if integrity.missing_page_numbers:
        return IntegrityFailure(IntegrityCode.MISSING_PAGES, integrity.missing_page_numbers)
    if integrity.unexpected_page_numbers:
        return IntegrityFailure(IntegrityCode.UNEXPECTED_PAGES, integrity.unexpected_page_numbers)
    if integrity.incomplete_page_numbers:
        return IntegrityFailure(IntegrityCode.INCOMPLETE_PAGES, integrity.incomplete_page_numbers)
    invalid = tuple(n for s in integrity.question_sections for n in s.invalid_numbers)
    if invalid:
        return IntegrityFailure(IntegrityCode.INVALID_QUESTION_NUMBERS, invalid)
    if integrity.question_count == 0:
        return IntegrityFailure(IntegrityCode.NO_QUESTIONS)
    if integrity.pending_images:
        # 编号是每张图所在的页码（一张一个，可重复）——张数与页码都从这一份里读。
        return IntegrityFailure(
            IntegrityCode.PENDING_IMAGES, tuple(image.page_number for image in integrity.pending_images)
        )
    return None


def integrity_warnings(integrity: DocumentIntegrity) -> list[IntegrityWarning]:
    """节内缺号——不阻断，只是提示教师确认（可能是真缺题，也可能是原卷本身跳号）。"""
    return [
        IntegrityWarning(section_id=sid, missing_numbers=tuple(numbers))
        for sid, numbers in section_gaps(integrity).items()
    ]
