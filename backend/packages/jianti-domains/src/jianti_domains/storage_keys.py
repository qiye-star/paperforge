"""对象存储 key 的语法：构造、解析、穿越防护。docs/rebuild/06 §4.5 的 key 规则表 +

§4.4 的上传上限。**纯逻辑零 IO**（不 import minio/httpx/sqlalchemy——见 domain-purity
契约），放在 ``jianti_domains`` 顶层而不是六个领域子包之一：``setup.cfg`` 的
``domain-isolation`` 契约只约束六个 ``jianti_domains.<domain>`` 互不 import，顶层兄弟模块
六个领域都能合法 import——``ports.py`` 已经是这个位置，本模块跟它同理。

## 为什么这里没有 ``LocalStorage``/``.env`` 风格的可配置项

``LIMITS``/``PRESIGN_*_TTL_SECONDS``/``MAX_IMAGE_*`` 全部是**常量，不是 ``Settings`` 字段**。
``300`` 秒、``100MB`` 这些数字都是验收条件里逐字写死的值——做成环境变量意味着一次
``.env`` 编辑就能静默作废一条验收标准，而且按 ``deploy/CLAUDE.md`` 坑#5 的 1:1 规则，
每加一个字段还要在 ``.env.example`` 占一行。只有凭据/region 这类真正因部署环境而变的量
才进 ``Settings``（见 ``jianti_adapters.storage``）。

## key 语法：白名单 + 拒绝，不修复

旧系统 ``lib/file-storage.ts::resolveStorageKey`` 是"先把 ``\\`` 规整成 ``/``、剥掉前导
``/``，再校验"——这个"先规整化再校验"的形状正是路径穿越漏洞常见的生长点。这里的
``parse_key`` 反过来：**先做严格的形状检查，检查不过直接拒绝，绝不做任何字符改写**。
没有历史脏数据需要向后兼容，没有理由宽容。

## per-document 而不是全局的 ``xobjects/``

``xobjects/{sha256}`` 挂在 ``documents/{document_id}/`` 下面，不是桶根——把它做成全局
内容寻址会打开一条跨租户侧信道（租户 A 从"我上传的图被去重了"这一个信号就能推断出
租户 B 持有相同内容的图片），也破坏了"每个对象 key 都能解析到唯一一行租户作用域记录"
这条 ACL 赖以成立的不变量。验收清单里"同内容的图只存一份"因此是**同一文档内**去重——
真实的重复场景（一张几何图被同一文档里的 4 个选项子题共用）本来就发生在文档内部。

## ``original/`` 不带文件名

旧系统 ``documents/{id}/original/{sanitized-filename}.pdf`` 是唯一把用户可控文本编进 key
的模板。这里固定成 ``documents/{id}/original/source.pdf``，一次性去掉四个问题：文件名
白名单正则、key 里出现 CJK 字符（06 对象回收的归并走查依赖字节序排序，纯 ASCII key
让这个论证不需要额外证明）、同一文档换名重传留下的孤儿对象、构造 key 时的一次额外 DB 读。
展示名本来就在 ``documents.name`` 列里；下载时的文件名通过预签名 GET 的
``response-content-disposition`` 头给出（``jianti_adapters.storage``），不需要编进 key。
"""

from __future__ import annotations

import re
from collections.abc import Callable
from dataclasses import dataclass
from enum import StrEnum
from typing import Final, Literal
from uuid import UUID

from jianti_core.errors import InvalidStorageKeyError
from jianti_core.types import PLATFORM_TENANT_ID

# ── 桶与用途 ────────────────────────────────────────────────


class Bucket(StrEnum):
    """对应 ``deploy/scripts/init-minio.sh`` 创建的三个桶（不含 ``jianti-`` 前缀，

    前缀由 ``jianti_adapters.storage`` 从 ``Settings`` 里拼）。
    """

    DOCUMENTS = "documents"
    PUBLIC = "public"
    UPLOADS = "uploads"


class Purpose(StrEnum):
    """上传/存储的用途，决定大小上限、允许的内容类型、以及 key 归属哪个模板。"""

    ORIGINAL = "original"
    PAGE = "page"
    XOBJECT = "xobject"
    CROP = "crop"
    GENERATED = "generated"
    SUBMISSION = "submission"


@dataclass(frozen=True, slots=True)
class UploadLimits:
    max_bytes: int
    content_types: frozenset[str]


#: docs/rebuild/06 §4.4；submission 的 10MB 上限没有旧系统对应物——旧系统没有学生拍照上传，
#: 是 docs/rebuild/13 的新规格，不是移植值（执行记录见 docs/rebuild/06 文末）。
LIMITS: Final[dict[Purpose, UploadLimits]] = {
    Purpose.ORIGINAL: UploadLimits(100 * 1024 * 1024, frozenset({"application/pdf"})),
    Purpose.PAGE: UploadLimits(
        20 * 1024 * 1024, frozenset({"image/jpeg", "image/png", "image/webp"})
    ),
    Purpose.XOBJECT: UploadLimits(20 * 1024 * 1024, frozenset({"image/jpeg", "image/png"})),
    Purpose.CROP: UploadLimits(20 * 1024 * 1024, frozenset({"image/jpeg"})),
    Purpose.GENERATED: UploadLimits(20 * 1024 * 1024, frozenset({"image/png"})),
    Purpose.SUBMISSION: UploadLimits(
        10 * 1024 * 1024, frozenset({"image/jpeg", "image/png", "image/webp"})
    ),
}

PRESIGN_GET_TTL_SECONDS: Final[int] = 300
#: 打印页要一次性签发一整份试卷的裁剪图 URL，300 秒的默认值对渲染耗时较长的场景偏紧
#: （docs/rebuild/12 §3.4）。
PRESIGN_GET_PRINT_TTL_SECONDS: Final[int] = 600
#: 打印预览页教师会停留较久（逐题核对、调整版式），600 秒——其余端点仍是默认的 300 秒
#: （docs/plan/12 全局约束「打印题图预签名有效期」；docs/rebuild/12 §3.4）。
PRINT_PRESIGN_TTL_SECONDS: Final[int] = 600
PRESIGN_PUT_TTL_SECONDS: Final[int] = 600
#: 对象回收（gc-objects）的宽限期：晚于这个时间创建、仍未被任何行引用的对象才可能是孤儿。
UPLOAD_GRACE_HOURS: Final[int] = 24

#: 旧系统 lib/page-image.ts 的既有阈值，逐字保留。
MAX_IMAGE_SIDE: Final[int] = 20_000
MAX_IMAGE_PIXELS: Final[int] = 40_000_000

#: 旧系统 app/api/documents/route.ts 的 PDF 嗅探——只看头 5 字节，服务端刻意不做更深的解析。
PDF_MAGIC: Final[bytes] = b"%PDF-"


# ── 类型化 key ──────────────────────────────────────────────


@dataclass(frozen=True, slots=True)
class DocumentKey:
    """``documents/{document_id}/...`` 下的五种用途（original/page/xobject/crop/generated）

    共用一个类型——它们都以同一个 document_id 为归属根，ACL 判定的谓词也相同
    （见 ``jianti_api.files_acl``），拆成五个类只会让调用方多写五份 ``isinstance``。
    """

    purpose: Purpose
    document_id: UUID
    page_number: int | None = None
    question_id: UUID | None = None
    asset_id: UUID | None = None
    sha256: str | None = None
    extension: str = ""


@dataclass(frozen=True, slots=True)
class SubmissionKey:
    submission_id: UUID
    question_id: UUID
    index: int
    extension: str


type StorageKey = DocumentKey | SubmissionKey


# ── 构造 ────────────────────────────────────────────────────


def original_key(document_id: UUID) -> str:
    return f"documents/{document_id}/original/source.pdf"


def page_key(document_id: UUID, page_number: int, sha256: str, extension: str) -> str:
    return f"documents/{document_id}/pages/{page_number:04d}-{sha256}.{extension}"


def xobject_key(document_id: UUID, sha256: str, extension: str) -> str:
    return f"documents/{document_id}/xobjects/{sha256}.{extension}"


def crop_key(document_id: UUID, question_id: UUID, asset_id: UUID) -> str:
    return f"documents/{document_id}/crops/{question_id}/{asset_id}.jpg"


def generated_key(document_id: UUID, question_id: UUID, name: str = "diagram") -> str:
    """旧系统 ``app/api/variation-runs/[runId]/accept/route.ts:158`` 写入

    ``question_assets.crop_key``（不是独立字段）的那个前缀——doc §4.5 的表漏了它，
    补进来的原因见文档执行记录：不进 GC 引用集会导致已采用的变式题图在 24 小时后被删除。
    """
    return f"documents/{document_id}/generated/{question_id}/{name}.png"


def submission_image_key(submission_id: UUID, question_id: UUID, index: int, extension: str) -> str:
    return f"submissions/{submission_id}/{question_id}/{index}.{extension}"


# ── 解析 + 穿越防护 ─────────────────────────────────────────

_UUID_PATTERN = r"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}"
_SHA_PATTERN = r"[0-9a-f]{64}"
_IMAGE_EXT_PATTERN = r"jpg|png|webp"
_XOBJECT_EXT_PATTERN = r"jpg|png"

_ORIGINAL_RE = re.compile(rf"documents/({_UUID_PATTERN})/original/source\.pdf")
_PAGE_RE = re.compile(
    rf"documents/({_UUID_PATTERN})/pages/(\d{{4,}})-({_SHA_PATTERN})\.({_IMAGE_EXT_PATTERN})"
)
_XOBJECT_RE = re.compile(
    rf"documents/({_UUID_PATTERN})/xobjects/({_SHA_PATTERN})\.({_XOBJECT_EXT_PATTERN})"
)
_CROP_RE = re.compile(rf"documents/({_UUID_PATTERN})/crops/({_UUID_PATTERN})/({_UUID_PATTERN})\.jpg")
_GENERATED_RE = re.compile(
    rf"documents/({_UUID_PATTERN})/generated/({_UUID_PATTERN})/([a-z][a-z0-9_-]*)\.png"
)
_SUBMISSION_RE = re.compile(
    rf"submissions/({_UUID_PATTERN})/({_UUID_PATTERN})/(\d+)\.({_IMAGE_EXT_PATTERN})"
)


def _build_original(match: re.Match[str]) -> DocumentKey:
    return DocumentKey(purpose=Purpose.ORIGINAL, document_id=UUID(match.group(1)), extension="pdf")


def _build_page(match: re.Match[str]) -> DocumentKey:
    return DocumentKey(
        purpose=Purpose.PAGE,
        document_id=UUID(match.group(1)),
        page_number=int(match.group(2)),
        sha256=match.group(3),
        extension=match.group(4),
    )


def _build_xobject(match: re.Match[str]) -> DocumentKey:
    return DocumentKey(
        purpose=Purpose.XOBJECT,
        document_id=UUID(match.group(1)),
        sha256=match.group(2),
        extension=match.group(3),
    )


def _build_crop(match: re.Match[str]) -> DocumentKey:
    return DocumentKey(
        purpose=Purpose.CROP,
        document_id=UUID(match.group(1)),
        question_id=UUID(match.group(2)),
        asset_id=UUID(match.group(3)),
        extension="jpg",
    )


def _build_generated(match: re.Match[str]) -> DocumentKey:
    return DocumentKey(
        purpose=Purpose.GENERATED,
        document_id=UUID(match.group(1)),
        question_id=UUID(match.group(2)),
        extension="png",
    )


def _build_submission(match: re.Match[str]) -> SubmissionKey:
    return SubmissionKey(
        submission_id=UUID(match.group(1)),
        question_id=UUID(match.group(2)),
        index=int(match.group(3)),
        extension=match.group(4),
    )


_KeyBuilder = Callable[[re.Match[str]], StorageKey]

_PARSERS: Final[tuple[tuple[re.Pattern[str], _KeyBuilder], ...]] = (
    (_ORIGINAL_RE, _build_original),
    (_PAGE_RE, _build_page),
    (_XOBJECT_RE, _build_xobject),
    (_CROP_RE, _build_crop),
    (_GENERATED_RE, _build_generated),
    (_SUBMISSION_RE, _build_submission),
)


def _validate_shape(key: str) -> None:
    """穿越防护的第一层：跟具体模板无关的、纯字符层面的拒绝规则。

    刻意不做任何改写（不剥前导 ``/``、不把 ``\\`` 换成 ``/``）——旧系统
    ``resolveStorageKey`` 那种"先规整化再校验"的形状本身就是穿越漏洞的温床。
    """
    if not key:
        raise InvalidStorageKeyError("存储对象路径不能为空")
    if len(key) > 1024:
        raise InvalidStorageKeyError("存储对象路径过长")
    if not key.isascii():
        raise InvalidStorageKeyError("存储对象路径含非 ASCII 字符")
    if any(ord(char) < 0x20 for char in key):
        raise InvalidStorageKeyError("存储对象路径含控制字符")
    if "\\" in key or "%" in key:
        raise InvalidStorageKeyError("存储对象路径含非法字符")
    if key.startswith("/") or key.endswith("/") or "//" in key:
        raise InvalidStorageKeyError("存储对象路径首尾或中间不能有多余的斜杠")
    for segment in key.split("/"):
        if segment in {"", ".", ".."}:
            raise InvalidStorageKeyError("存储对象路径包含非法段")


def parse_key(key: str) -> StorageKey:
    """把一个字符串 key 解析成类型化的 ``StorageKey``，任何不合法输入一律抛

    ``InvalidStorageKeyError``（422），绝不返回一个"看起来可用"的近似结果。

    ``documents/../../etc/passwd`` 会在 ``_validate_shape`` 的逐段检查（含 ``..`` 段）
    和下面的 ``fullmatch``（形状完全对不上任何模板）两处各死一次。

    用 ``re.fullmatch`` 而不是 ``re.match(pattern + "$")``——``$`` 在多行模式外也会匹配
    字符串末尾换行符**之前**的位置，一个以换行符结尾的 key 用 ``match + "$"`` 能通过，
    ``fullmatch`` 则会正确拒绝。
    """
    _validate_shape(key)
    for pattern, builder in _PARSERS:
        match = pattern.fullmatch(key)
        if match is not None:
            return builder(match)
    raise InvalidStorageKeyError(f"无法识别的存储对象路径：{key}")


def bucket_for(parsed: StorageKey, *, tenant_id: UUID) -> Bucket:
    """key 语法本身没有桶判别位——桶只能从"这个对象归属哪一行、那一行属于哪个租户"推出来。

    平台题库（``tenant_id == PLATFORM_TENANT_ID``）的对象存进公开桶，其余一律私有文档桶；
    答题卡照片固定在 uploads 桶。这个函数不做 IO，调用方已经查过归属行才会调用它。
    """
    if isinstance(parsed, SubmissionKey):
        return Bucket.UPLOADS
    if tenant_id == PLATFORM_TENANT_ID:
        return Bucket.PUBLIC
    return Bucket.DOCUMENTS


def root_resource(parsed: StorageKey) -> tuple[Literal["document", "submission"], UUID]:
    """这个 key 归属哪一张表的哪一行——``jianti_api.files_acl`` 用它决定查哪张表做鉴权。"""
    if isinstance(parsed, DocumentKey):
        return ("document", parsed.document_id)
    return ("submission", parsed.submission_id)


def purpose_of(parsed: StorageKey) -> Purpose:
    if isinstance(parsed, DocumentKey):
        return parsed.purpose
    return Purpose.SUBMISSION
