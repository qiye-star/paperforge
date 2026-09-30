"""原卷的归属谓词（终审 C1，决策 E5）：**唯一**一处定义「调用方能碰哪些文档」。

原卷是上传者的私人工作区——页图、原卷、每道题的私人内容都挂在它下面。同校别的老师即使能经题库看到其中几道
``school`` 题，也不能列出、打开、改动、删除、重新识别、入库别人的文档：

- **教师**：本租户 + ``documents.created_by = 调用方``。别人的文档与「不存在」同响应（404），列表直接不出现。
- 其它角色：本租户（校管没有文档端点的 ``Action``，这里不替它放宽也不收紧；对象读授权另见 ``files_acl``）；
  文档对象的写（``uploader_only=True``）不分角色只给上传者本人。

个人租户的唯一用户就是全部文档的上传者，不受影响。变式采用的合成文档 ``created_by`` 是采用它的老师；平台公共
题库的合成文档在平台租户里，本租户谓词本来就挡在外面。

``documents.py`` 的 ``_get_document_or_404`` / ``listDocuments``、``answer_imports.py`` 的答案卷来源、
``files_acl`` 的文档写分支都只调这一个函数，不各写一份。
"""

from __future__ import annotations

from sqlalchemy import ColumnElement, false

from jianti_adapters.db.models.ingestion import Document
from jianti_core.types import Role, TenantContext


def owned_document_conditions(
    ctx: TenantContext, *, uploader_only: bool = False
) -> list[ColumnElement[bool]]:
    """``WHERE`` 条件列表：文档属于调用方租户，教师再加「是自己上传的」（没有 user_id 的上下文恒假）。

    ``uploader_only``：不分角色都要求是上传者本人——文档对象的**写**（上传票据）用：校管没有上传原卷的权限，
    也不该拿别的老师的文档 id 签一张覆盖原卷 / 页图的上传票据。
    """
    conditions: list[ColumnElement[bool]] = [Document.tenant_id == ctx.tenant_id]
    if uploader_only or ctx.role is Role.TEACHER:
        conditions.append(false() if ctx.user_id is None else Document.created_by == ctx.user_id)
    return conditions


__all__ = ["owned_document_conditions"]
