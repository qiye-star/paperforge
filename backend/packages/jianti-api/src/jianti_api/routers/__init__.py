"""按资源分组的路由。见 docs/rebuild/06 第六节的路由分组表；``/platform/*`` 全部挂 ``require_ops``。

``ALL_ROUTERS`` 是 ``jianti_api.main`` 装配 app 的唯一入口——新增一个 router 模块只需要在这里
加一行，不需要改 ``main.py``。

## 本阶段（06）之后，16 组路由分组的落地状态

已建（真实端点或契约占位，见各文件顶部的说明）：

- ``/healthz``（02，06 补齐 response_model/operation_id）
- ``/auth``、``/platform``（05）
- ``/questions``（06：``listQuestions``/``getQuestion`` 真实，其余占位）
- ``/documents``（06：``getDocument``/``confirmPageUpload`` 真实，其余占位）
- ``/bank``（06：占位）
- ``/paper-library``、``/papers``（06：占位）
- ``/tenant``（06：占位）
- ``/files``（06：``createUploadTicket``/``createDownloadUrl`` 真实——预签名票据签发，
  见 ``jianti_api.files_acl`` 与 ``jianti_adapters.storage``）

**预留但本阶段不建文件**，对应功能阶段落地时再加对应模块并在这里注册：
``question-folders``（11）/ ``paper-folders``、``paper-templates``（12）/ ``classes``、
``assignments``、``submissions``、``practice``（13）/ ``models``、``usage``（07）。
"""

from fastapi import APIRouter

from jianti_api.routers import auth, bank, documents, files, health, papers, platform, questions, tenant

ALL_ROUTERS: tuple[APIRouter, ...] = (
    health.router,
    auth.router,
    platform.router,
    questions.router,
    documents.router,
    bank.router,
    papers.router,
    tenant.router,
    files.router,
)

__all__ = [
    "ALL_ROUTERS",
    "auth",
    "bank",
    "documents",
    "files",
    "health",
    "papers",
    "platform",
    "questions",
    "tenant",
]
