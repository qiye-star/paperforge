"""按资源分组的路由。见 docs/rebuild/06 第六节的路由分组表；``/platform/*`` 全部挂 ``require_ops``。

``ALL_ROUTERS`` 是 ``jianti_api.main`` 装配 app 的唯一入口——新增一个 router 模块只需要在这里
加一行，不需要改 ``main.py``。

## 本阶段（06）之后，16 组路由分组的落地状态

已建（真实端点或契约占位，见各文件顶部的说明）：

- ``/healthz``（02，06 补齐 response_model/operation_id）
- ``/auth``、``/platform``（05）
- ``/questions``（06：``listQuestions``/``getQuestion`` 真实，其余占位）
- ``/documents``（06：``getDocument``/``confirmPageUpload`` 真实；08 补充
  ``queueDocumentExtraction``/``streamDocumentEvents``/``getDocumentProgress`` 真实；
  ``review``/``delete`` 仍占位）
- ``/bank``（06：占位）
- ``/paper-library``、``/papers``（06：占位）
- ``/tenant``（06：占位）
- ``/files``（06：``createUploadTicket``/``createDownloadUrl`` 真实——预签名票据签发，
  见 ``jianti_api.files_acl`` 与 ``jianti_adapters.storage``）

- ``/models``、``/usage``（07：模型网关与计量计费，真实端点——``/models`` 全部真实，
  ``/usage`` 全部真实；``/platform/model-profiles``、``/platform/tenants/{id}/quotas``
  也在这个阶段加进 ``platform.py``，两个跨租户账单聚合端点占位见 14）

- ``/queue``（08：识题队列总览与控制，真实端点——``getExtractionQueue``/
  ``streamQueueEvents``/``pauseExtractionQueue``/``resumeExtractionQueue``/
  ``setExtractionConcurrency``，见 ``queue.py``）

- ``/documents/{id}/answer-imports/*``（10 Task 5B：答案卷补充导入的三个端点——
  ``createAnswerImportBatch``/``getAnswerImport``/``bindAnswerImport``，见
  ``answer_imports.py``；与 ``documents.py`` 同一个 prefix，独立模块避免那个文件继续膨胀）

**预留但本阶段不建文件**，对应功能阶段落地时再加对应模块并在这里注册：
``question-folders``（11）/ ``paper-folders``、``paper-templates``（12）/ ``classes``、
``assignments``、``submissions``、``practice``（13）。
"""

from fastapi import APIRouter

from jianti_api.routers import (
    answer_imports,
    auth,
    bank,
    documents,
    files,
    health,
    models,
    papers,
    platform,
    questions,
    queue,
    tenant,
    usage,
)

ALL_ROUTERS: tuple[APIRouter, ...] = (
    health.router,
    auth.router,
    platform.router,
    questions.router,
    documents.router,
    # 10 阶段 Task 5B：答案卷补充导入的三个端点（挂在 /documents/{id}/answer-imports/* 下，
    # 与 documents.router 共用 prefix，段数不同、无路径冲突）。documents 之后注册即可。
    answer_imports.router,
    bank.router,
    papers.router,
    tenant.router,
    files.router,
    models.router,
    usage.router,
    queue.router,
)

__all__ = [
    "ALL_ROUTERS",
    "answer_imports",
    "auth",
    "bank",
    "documents",
    "files",
    "health",
    "models",
    "papers",
    "platform",
    "questions",
    "queue",
    "tenant",
    "usage",
]
