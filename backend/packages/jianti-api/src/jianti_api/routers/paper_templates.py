"""``/paper-templates``：我的模板（D4/R22）——教师自建的组卷模板（预设 + 板块结构 + 分值

规则），四个内置预设（``zhongkao_math``/``gaokao_math``/``daily_homework``/``classroom_quiz``）
是前端冻结数据，不落在这张表里，这里从不返回它们。

规则很薄（同租户内不重名、按学科/学段过滤），直接在
``jianti_adapters.papers.template_repository.PaperTemplateRepository`` 里做校验 + 落库，
没有单独的 domain 模块——同 ``routers/question_folders.py`` 的形状。
"""

from __future__ import annotations

from typing import Annotated
from uuid import UUID

from fastapi import APIRouter, Depends, Query
from sqlalchemy.ext.asyncio import AsyncSession

from jianti_adapters.db.enums import PaperTemplateKind
from jianti_adapters.db.models.papers import PaperTemplate
from jianti_adapters.papers.template_repository import PaperTemplateRepository
from jianti_api.deps import get_session, require
from jianti_api.paper_template_schemas import PaperTemplateIn, PaperTemplateOut
from jianti_api.schemas import CamelModel
from jianti_core.errors import NotFoundError
from jianti_core.types import TenantContext
from jianti_domains.identity.policy import Action

router = APIRouter(prefix="/paper-templates", tags=["paper-templates"])


class PaperTemplateListParams(CamelModel):
    subject: str | None = None
    stage: str | None = None


async def _get_or_404(repo: PaperTemplateRepository, template_id: UUID) -> PaperTemplate:
    template = await repo.get(template_id)
    if template is None:
        raise NotFoundError()
    return template


@router.get(
    "",
    response_model=list[PaperTemplateOut],
    operation_id="listPaperTemplates",
    summary="我的模板列表，按学科/学段过滤，按更新时间降序",
)
async def list_paper_templates(
    ctx: Annotated[TenantContext, Depends(require(Action.PAPER_CREATE))],
    session: Annotated[AsyncSession, Depends(get_session)],
    params: Annotated[PaperTemplateListParams, Query()],
) -> list[PaperTemplateOut]:
    repo = PaperTemplateRepository(session, ctx.tenant_id)
    templates = await repo.list(subject=params.subject, stage=params.stage)
    return [PaperTemplateOut.model_validate(template) for template in templates]


@router.post(
    "",
    response_model=PaperTemplateOut,
    status_code=201,
    operation_id="createPaperTemplate",
    summary="新建我的模板",
)
async def create_paper_template(
    payload: PaperTemplateIn,
    ctx: Annotated[TenantContext, Depends(require(Action.PAPER_CREATE))],
    session: Annotated[AsyncSession, Depends(get_session)],
) -> PaperTemplateOut:
    """顺序：查一次同名（``ensure_name_available``）→ 建行 → ``save()``（内部 flush，

    ``IntegrityError`` 兜底翻译成同一个 ``DuplicateNameError``，兜真实并发竞态）。
    """
    repo = PaperTemplateRepository(session, ctx.tenant_id)
    await repo.ensure_name_available(name=payload.name)

    template = PaperTemplate(
        tenant_id=ctx.tenant_id,
        name=payload.name,
        subject=payload.subject,
        stage=payload.stage,
        kind=PaperTemplateKind.CUSTOM,
        description="",
        preset_key=payload.preset_key.value,
        adjustables=payload.adjustables.model_dump(mode="json", by_alias=True),
    )
    session.add(template)
    await repo.save(template)
    return PaperTemplateOut.model_validate(template)


@router.put(
    "/{template_id}",
    response_model=PaperTemplateOut,
    operation_id="replacePaperTemplate",
    summary="整体覆盖我的模板",
)
async def replace_paper_template(
    template_id: UUID,
    payload: PaperTemplateIn,
    ctx: Annotated[TenantContext, Depends(require(Action.PAPER_CREATE))],
    session: Annotated[AsyncSession, Depends(get_session)],
) -> PaperTemplateOut:
    repo = PaperTemplateRepository(session, ctx.tenant_id)
    template = await _get_or_404(repo, template_id)
    await repo.ensure_name_available(name=payload.name, exclude_id=template_id)

    template.name = payload.name
    template.subject = payload.subject
    template.stage = payload.stage
    template.preset_key = payload.preset_key.value
    template.adjustables = payload.adjustables.model_dump(mode="json", by_alias=True)
    await repo.save(template)
    return PaperTemplateOut.model_validate(template)


@router.delete(
    "/{template_id}",
    status_code=204,
    operation_id="deletePaperTemplate",
    summary="删除我的模板",
)
async def delete_paper_template(
    template_id: UUID,
    ctx: Annotated[TenantContext, Depends(require(Action.PAPER_CREATE))],
    session: Annotated[AsyncSession, Depends(get_session)],
) -> None:
    repo = PaperTemplateRepository(session, ctx.tenant_id)
    template = await _get_or_404(repo, template_id)
    await session.delete(template)
    await session.flush()
