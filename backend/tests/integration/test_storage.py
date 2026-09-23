"""存储层集成测试：真实 MinIO + 真实 Postgres。docs/rebuild/06 §4/§4.6 的验收项里

只有这里能验证的部分——预签名 POST 真的能被浏览器/httpx 发起、体积上限真的在 MinIO
侧被拒绝、``S3_PUBLIC_ENDPOINT`` 真的是浏览器能解析的地址、GC 端到端。

## 环境变量

跟 ``tests/integration/conftest.py`` 的 ``JIANTI_TEST_DATABASE_URL`` 同一个约定：
测试专用变量不进 ``Settings``（见该文件文档字符串的理由），未设置时整个文件跳过。

::

    export JIANTI_TEST_S3_ENDPOINT=http://localhost:9000
    export JIANTI_TEST_S3_ACCESS_KEY=<service account access key>
    export JIANTI_TEST_S3_SECRET_KEY=<service account secret key>
    # 可选，默认等于 JIANTI_TEST_S3_ENDPOINT：
    export JIANTI_TEST_S3_PUBLIC_ENDPOINT=http://localhost:9000
    # 可选，默认 jianti-test——一个刮擦桶，不碰 jianti-documents/jianti-public/jianti-uploads：
    export JIANTI_TEST_S3_BUCKET=jianti-test
    uv run pytest tests/integration/test_storage.py -q

## 已知不可自动化：24 小时 GC 宽限期

MinIO 对象的 ``last_modified`` 没法回拨，这里的 GC 测试用 ``grace_hours=0`` 只证明
**孤儿检测**本身；宽限期的算术（"新对象不判孤儿"）由
``tests/unit/test_gc_plan.py`` 用注入的 ``clock`` 证明。这是刻意的分工，不是缺口。
"""

from __future__ import annotations

import os
from urllib.parse import urlsplit
from uuid import uuid4

import httpx
import pytest
import pytest_asyncio
from sqlalchemy.ext.asyncio import AsyncSession

from jianti_adapters.admin.gc_objects import apply_gc_plan, build_gc_plan
from jianti_adapters.storage.config import S3Config, split_endpoint
from jianti_adapters.storage.minio_storage import MinioStorage
from jianti_domains.storage_keys import Bucket
from tests.integration._seed import SeedFactory


def _require_s3_env() -> dict[str, str]:
    endpoint = os.environ.get("JIANTI_TEST_S3_ENDPOINT")
    access_key = os.environ.get("JIANTI_TEST_S3_ACCESS_KEY")
    secret_key = os.environ.get("JIANTI_TEST_S3_SECRET_KEY")
    if not endpoint or not access_key or not secret_key:
        pytest.skip(
            "JIANTI_TEST_S3_ENDPOINT / JIANTI_TEST_S3_ACCESS_KEY / JIANTI_TEST_S3_SECRET_KEY"
            " 未设置，跳过 tests/integration/test_storage.py。设置方法见本文件顶部的 docstring。"
        )
    return {
        "endpoint": endpoint,
        "public_endpoint": os.environ.get("JIANTI_TEST_S3_PUBLIC_ENDPOINT", endpoint),
        "access_key": access_key,
        "secret_key": secret_key,
        "bucket": os.environ.get("JIANTI_TEST_S3_BUCKET", "jianti-test"),
    }


@pytest.fixture(scope="session")
def s3_env() -> dict[str, str]:
    return _require_s3_env()


@pytest.fixture(scope="session")
def s3_config(s3_env: dict[str, str]) -> S3Config:
    internal_host, internal_secure = split_endpoint(s3_env["endpoint"])
    public_host, public_secure = split_endpoint(s3_env["public_endpoint"])
    # 三个 Bucket 枚举值全部映射到同一个刮擦桶——这批测试只关心"真实 MinIO 上跑得通"，
    # 不测桶隔离（那不是这个文件的职责），一个桶就够,免去要求操作者预先建三个桶。
    scratch = s3_env["bucket"]
    return S3Config(
        internal_host=internal_host,
        internal_secure=internal_secure,
        public_host=public_host,
        public_secure=public_secure,
        access_key=s3_env["access_key"],
        secret_key=s3_env["secret_key"],
        region="us-east-1",
        bucket_names={Bucket.DOCUMENTS: scratch, Bucket.PUBLIC: scratch, Bucket.UPLOADS: scratch},
    )


@pytest_asyncio.fixture(loop_scope="session")
async def storage(s3_config: S3Config) -> MinioStorage:
    return MinioStorage(s3_config)


async def test_presigned_post_round_trip(storage: MinioStorage) -> None:
    tenant_id = uuid4()
    key = f"documents/{uuid4()}/original/source.pdf"
    data = b"%PDF-1.4 integration test content"

    ticket = await storage.presigned_upload(
        key, bucket=Bucket.DOCUMENTS, content_type="application/pdf", max_bytes=1024, tenant_id=tenant_id
    )
    assert ticket.method == "POST"

    try:
        async with httpx.AsyncClient() as client:
            response = await client.post(
                ticket.url, data=dict(ticket.fields), files={"file": ("source.pdf", data, "application/pdf")}
            )
        assert response.status_code in (200, 201, 204), response.text

        stat = await storage.stat(key, bucket=Bucket.DOCUMENTS)
        assert stat is not None
        assert stat.size == len(data)
    finally:
        await storage.delete(key, bucket=Bucket.DOCUMENTS)
    assert await storage.stat(key, bucket=Bucket.DOCUMENTS) is None


async def test_presigned_post_rejects_body_over_the_signed_size_limit(storage: MinioStorage) -> None:
    """这是选预签名 POST 而不是 PUT 的理由本身：PUT 的 URL 没法拦体积，这里 MinIO

    在收到超限请求的那一刻就直接拒绝，字节从未落地。
    """
    tenant_id = uuid4()
    key = f"documents/{uuid4()}/original/source.pdf"
    oversize = b"x" * (30 * 1024 * 1024)  # 远超下面签的 100 字节上限

    ticket = await storage.presigned_upload(
        key, bucket=Bucket.DOCUMENTS, content_type="application/pdf", max_bytes=100, tenant_id=tenant_id
    )
    async with httpx.AsyncClient() as client:
        response = await client.post(
            ticket.url, data=dict(ticket.fields), files={"file": ("source.pdf", oversize, "application/pdf")}
        )
    assert response.status_code >= 400, "预签名 POST 的 content-length-range 条件应该拒绝超限请求"
    assert await storage.stat(key, bucket=Bucket.DOCUMENTS) is None


async def test_public_endpoint_url_is_browser_resolvable(
    storage: MinioStorage, s3_env: dict[str, str]
) -> None:
    """验收清单原句的可自动化部分：预签名 GET URL 在宿主机浏览器能直接打开。

    浏览器那一半没法自动化，但"签发出的 URL 指向 S3_PUBLIC_ENDPOINT 而不是内网
    S3_ENDPOINT"这件事可以——这正是 deploy/CLAUDE.md 坑#1 描述的那个真实 bug 的探针：
    对内网 host 签名，URL 在浏览器里永远打不开。
    """
    key = f"documents/{uuid4()}/original/source.pdf"
    await storage.put_bytes(key, b"hello world", bucket=Bucket.DOCUMENTS, content_type="text/plain")
    try:
        url = await storage.presigned_get(key, bucket=Bucket.DOCUMENTS)
        assert urlsplit(url).netloc == urlsplit(s3_env["public_endpoint"]).netloc

        async with httpx.AsyncClient() as client:
            response = await client.get(url)
        assert response.status_code == 200
        assert response.content == b"hello world"
    finally:
        await storage.delete(key, bucket=Bucket.DOCUMENTS)


async def test_gc_end_to_end_keeps_referenced_deletes_orphan(
    storage: MinioStorage, db_session: AsyncSession, seed: SeedFactory
) -> None:
    """3 个对象在刮擦桶里，2 个在 PG 里被引用（一个通过 pages.storage_key，一个通过

    question_assets.crop_key），``build_gc_plan(grace_hours=0)`` 必须恰好列出第 3 个。
    """
    tenant = await seed.tenant()
    document = await seed.document(tenant.id)
    section = await seed.section(document)
    question = await seed.question(document, section, "1")

    page = await seed.page(document, 1)
    crop_key = f"documents/{document.id}/crops/{question.id}/{uuid4()}.jpg"
    await seed.question_asset(question, crop_key=crop_key)

    orphan_key = f"documents/{document.id}/xobjects/{'a' * 64}.jpg"
    all_keys = [page.storage_key, crop_key, orphan_key]

    for key in all_keys:
        await storage.put_bytes(key, b"x", bucket=Bucket.DOCUMENTS, content_type="image/jpeg")

    try:
        plan = await build_gc_plan(
            db_session,
            storage,
            bucket=Bucket.DOCUMENTS,
            prefix=f"documents/{document.id}/",
            grace_hours=0,
        )
        assert plan.aborted_reason is None
        assert [o.key for o in plan.orphans] == [orphan_key]

        deleted = await apply_gc_plan(storage, plan)
        assert deleted == 1

        assert await storage.stat(orphan_key, bucket=Bucket.DOCUMENTS) is None
        assert await storage.stat(page.storage_key, bucket=Bucket.DOCUMENTS) is not None
        assert await storage.stat(crop_key, bucket=Bucket.DOCUMENTS) is not None
    finally:
        for key in all_keys:
            await storage.delete(key, bucket=Bucket.DOCUMENTS)
