"""识题管道的 SQL 仓储与图片裁剪实现。docs/rebuild/08 stage 08 T12。

``jianti_domains.ingestion.ports`` 定义的 ``ExtractionRepositoryPort``/``ImageCropPort``
两个 Protocol 在这里落地成真实的 PostgreSQL 仓储与 Pillow 裁剪器——Task 8 的三个纯服务
函数（``jianti_domains.ingestion.service``）在生产环境实际运行时对接的正是这两个类。
"""

from jianti_adapters.ingestion.cropper import PillowCropper, StubCropper
from jianti_adapters.ingestion.repository import ProgressPublisher, SqlExtractionRepository

__all__ = ["PillowCropper", "ProgressPublisher", "SqlExtractionRepository", "StubCropper"]
