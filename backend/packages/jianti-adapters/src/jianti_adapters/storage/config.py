"""从 ``Settings`` 拆出 ``MinioStorage`` 构造所需的值。

``minio.Minio()`` 收的是 ``host:port`` + ``secure: bool``，而 ``deploy/.env`` 里
``S3_ENDPOINT``/``S3_PUBLIC_ENDPOINT`` 是完整 URL（``http://host.docker.internal:9000``）——
``split_endpoint`` 就是这两种形状之间的转换，两处都要用（内网 client 一次，预签名 client 一次）。
"""

from __future__ import annotations

from dataclasses import dataclass
from functools import lru_cache
from urllib.parse import urlsplit

from jianti_core.config import settings
from jianti_domains.storage_keys import Bucket


def split_endpoint(url: str) -> tuple[str, bool]:
    parsed = urlsplit(url)
    if parsed.scheme not in {"http", "https"}:
        raise ValueError(f"S3 endpoint 必须是 http(s) URL：{url!r}")
    if not parsed.netloc:
        raise ValueError(f"S3 endpoint 缺少 host:port：{url!r}")
    return parsed.netloc, parsed.scheme == "https"


@dataclass(frozen=True, slots=True)
class S3Config:
    internal_host: str
    internal_secure: bool
    public_host: str
    public_secure: bool
    access_key: str
    secret_key: str
    region: str
    bucket_names: dict[Bucket, str]


@lru_cache(maxsize=1)
def load_s3_config() -> S3Config:
    """凭据为空时**大声失败**——静默构造一个匿名/无效凭据的 client 会产出签名错误的

    预签名 URL，表现为浏览器 403，是这类问题里最难定位的一种：错误发生的地方
    （浏览器请求 MinIO）离真正的原因（凭据没配）隔着一整个网络往返。
    """
    if not settings.s3_access_key or not settings.s3_secret_key.get_secret_value():
        raise ValueError(
            "S3_ACCESS_KEY / S3_SECRET_KEY 未配置。应用运行时不使用 MinIO root 凭据——"
            "跑一次 deploy/scripts/init-minio.sh，它会建一个 service account 并把"
            "凭据打印在终端，贴进 deploy/.env 对应两个字段。"
        )
    internal_host, internal_secure = split_endpoint(settings.s3_endpoint)
    public_host, public_secure = split_endpoint(settings.s3_public_endpoint)
    return S3Config(
        internal_host=internal_host,
        internal_secure=internal_secure,
        public_host=public_host,
        public_secure=public_secure,
        access_key=settings.s3_access_key,
        secret_key=settings.s3_secret_key.get_secret_value(),
        region=settings.s3_region,
        bucket_names={
            Bucket.DOCUMENTS: settings.s3_bucket_documents,
            Bucket.PUBLIC: settings.s3_bucket_public,
            Bucket.UPLOADS: settings.s3_bucket_uploads,
        },
    )
