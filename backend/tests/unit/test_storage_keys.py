"""``jianti_domains.storage_keys`` —— key 构造 ↔ 解析往返，穿越防护拒绝语料。

拒绝语料是这个模块唯一有安全爆炸半径的部分，照 TDD 的建议先写这批测试。
"""

from __future__ import annotations

from uuid import UUID, uuid4

import pytest

from jianti_core.errors import InvalidStorageKeyError
from jianti_core.types import PLATFORM_TENANT_ID
from jianti_domains.storage_keys import (
    Bucket,
    DocumentKey,
    Purpose,
    SubmissionKey,
    bucket_for,
    crop_key,
    generated_key,
    original_key,
    page_key,
    parse_key,
    purpose_of,
    root_resource,
    submission_image_key,
    xobject_key,
)

_DOC_ID = UUID("11111111-1111-1111-1111-111111111111")
_QUESTION_ID = UUID("22222222-2222-2222-2222-222222222222")
_ASSET_ID = UUID("33333333-3333-3333-3333-333333333333")
_SUBMISSION_ID = UUID("44444444-4444-4444-4444-444444444444")
_SHA = "a" * 64


# ── 构造 ↔ 解析往返 ─────────────────────────────────────────


def test_original_key_round_trip() -> None:
    key = original_key(_DOC_ID)
    assert key == f"documents/{_DOC_ID}/original/source.pdf"
    parsed = parse_key(key)
    assert isinstance(parsed, DocumentKey)
    assert parsed.purpose is Purpose.ORIGINAL
    assert parsed.document_id == _DOC_ID
    assert parsed.extension == "pdf"


def test_original_key_never_embeds_a_filename() -> None:
    """旧系统会把用户上传的文件名编进 key；这里刻意不这么做——见模块文档字符串。"""
    key = original_key(_DOC_ID)
    assert "source.pdf" in key
    assert key.count(".") == 1  # 唯一的点来自 "source.pdf" 本身


def test_page_key_round_trip() -> None:
    key = page_key(_DOC_ID, 7, _SHA, "jpg")
    assert key == f"documents/{_DOC_ID}/pages/0007-{_SHA}.jpg"
    parsed = parse_key(key)
    assert isinstance(parsed, DocumentKey)
    assert parsed.purpose is Purpose.PAGE
    assert parsed.page_number == 7
    assert parsed.sha256 == _SHA
    assert parsed.extension == "jpg"


def test_page_key_pads_page_number_to_four_digits() -> None:
    key = page_key(_DOC_ID, 3, _SHA, "png")
    assert "/pages/0003-" in key


def test_page_key_does_not_truncate_page_numbers_over_9999() -> None:
    key = page_key(_DOC_ID, 12345, _SHA, "png")
    assert "/pages/12345-" in key
    parsed = parse_key(key)
    assert isinstance(parsed, DocumentKey)
    assert parsed.page_number == 12345


def test_xobject_key_round_trip() -> None:
    key = xobject_key(_DOC_ID, _SHA, "png")
    parsed = parse_key(key)
    assert isinstance(parsed, DocumentKey)
    assert parsed.purpose is Purpose.XOBJECT
    assert parsed.sha256 == _SHA
    assert parsed.extension == "png"


def test_xobject_key_is_scoped_per_document_not_global() -> None:
    """两个不同文档各自上传同一张图，key 不相同——见模块文档字符串"per-document"的理由。"""
    other_doc_id = uuid4()
    key_a = xobject_key(_DOC_ID, _SHA, "jpg")
    key_b = xobject_key(other_doc_id, _SHA, "jpg")
    assert key_a != key_b
    assert str(_DOC_ID) in key_a
    assert str(other_doc_id) in key_b


def test_crop_key_round_trip() -> None:
    key = crop_key(_DOC_ID, _QUESTION_ID, _ASSET_ID)
    assert key == f"documents/{_DOC_ID}/crops/{_QUESTION_ID}/{_ASSET_ID}.jpg"
    parsed = parse_key(key)
    assert isinstance(parsed, DocumentKey)
    assert parsed.purpose is Purpose.CROP
    assert parsed.question_id == _QUESTION_ID
    assert parsed.asset_id == _ASSET_ID


def test_generated_key_round_trip() -> None:
    key = generated_key(_DOC_ID, _QUESTION_ID)
    assert key == f"documents/{_DOC_ID}/generated/{_QUESTION_ID}/diagram.png"
    parsed = parse_key(key)
    assert isinstance(parsed, DocumentKey)
    assert parsed.purpose is Purpose.GENERATED
    assert parsed.question_id == _QUESTION_ID


def test_submission_image_key_round_trip() -> None:
    key = submission_image_key(_SUBMISSION_ID, _QUESTION_ID, 2, "jpg")
    assert key == f"submissions/{_SUBMISSION_ID}/{_QUESTION_ID}/2.jpg"
    parsed = parse_key(key)
    assert isinstance(parsed, SubmissionKey)
    assert parsed.submission_id == _SUBMISSION_ID
    assert parsed.question_id == _QUESTION_ID
    assert parsed.index == 2
    assert parsed.extension == "jpg"


# ── bucket_for / root_resource / purpose_of ────────────────


def test_bucket_for_document_key_in_business_tenant_is_documents_bucket() -> None:
    parsed = parse_key(original_key(_DOC_ID))
    assert bucket_for(parsed, tenant_id=uuid4()) == Bucket.DOCUMENTS


def test_bucket_for_document_key_in_platform_tenant_is_public_bucket() -> None:
    parsed = parse_key(original_key(_DOC_ID))
    assert bucket_for(parsed, tenant_id=PLATFORM_TENANT_ID) == Bucket.PUBLIC


def test_bucket_for_submission_key_is_always_uploads_bucket() -> None:
    parsed = parse_key(submission_image_key(_SUBMISSION_ID, _QUESTION_ID, 1, "jpg"))
    assert bucket_for(parsed, tenant_id=uuid4()) == Bucket.UPLOADS
    assert bucket_for(parsed, tenant_id=PLATFORM_TENANT_ID) == Bucket.UPLOADS


def test_root_resource_of_document_key() -> None:
    parsed = parse_key(crop_key(_DOC_ID, _QUESTION_ID, _ASSET_ID))
    assert root_resource(parsed) == ("document", _DOC_ID)


def test_root_resource_of_submission_key() -> None:
    parsed = parse_key(submission_image_key(_SUBMISSION_ID, _QUESTION_ID, 0, "png"))
    assert root_resource(parsed) == ("submission", _SUBMISSION_ID)


def test_purpose_of_submission_key_is_submission() -> None:
    parsed = parse_key(submission_image_key(_SUBMISSION_ID, _QUESTION_ID, 0, "png"))
    assert purpose_of(parsed) is Purpose.SUBMISSION


# ── 拒绝语料：路径穿越与畸形输入 ────────────────────────────


@pytest.mark.parametrize(
    "key",
    [
        "documents/../../etc/passwd",
        f"documents/{_DOC_ID}/original/../../../etc/passwd",
        "documents/..%2f..%2fetc/passwd",
        f"/documents/{_DOC_ID}/original/source.pdf",  # 前导斜杠
        f"documents/{_DOC_ID}//original/source.pdf",  # 双斜杠
        f"documents/{_DOC_ID}/original/source.pdf/",  # 尾随斜杠
        f"documents/{_DOC_ID}/./original/source.pdf",  # "." 段
        f"documents/{_DOC_ID}/original/source.pdf\n",  # 结尾换行
        "..",
        ".",
        "",
        "documents/" + "a" * 2000 + "/original/source.pdf",  # 超长
        r"C:\windows\system32",
        f"documents/{_DOC_ID}/original/source.pdf\x00",  # NUL 字节
        f"documents/not-a-uuid/pages/0001-{_SHA}.jpg",  # 非法 UUID
        f"documents/{_DOC_ID}/pages/0001-{'a' * 63}.jpg",  # sha256 少一位
        f"documents/{_DOC_ID}/pages/0001-{_SHA}.exe",  # 非法扩展名
        f"DOCUMENTS/{_DOC_ID}/original/source.pdf",  # 大写前缀
        # 大写 UUID——_DOC_ID 全是数字，.upper() 不会改变任何字符，换一个真正带 a-f 字母的值。
        "documents/AABBCCDD-1234-5678-9ABC-DEF012345678/original/source.pdf",
        "imports/x/y/z.jpg",  # decisions 15：.jianti 分享包已删除，imports/ 不再是合法前缀
        f"documents/{_DOC_ID}/xobjects/{_SHA}.gif",  # xobject 不接受 gif
    ],
)
def test_parse_key_rejects_hostile_or_malformed_input(key: str) -> None:
    with pytest.raises(InvalidStorageKeyError):
        parse_key(key)


def test_rejected_key_error_has_the_stable_code() -> None:
    with pytest.raises(InvalidStorageKeyError) as excinfo:
        parse_key("documents/../../etc/passwd")
    assert excinfo.value.code == "invalid_storage_key"
    assert excinfo.value.status == 422
