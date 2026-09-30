"""``ExtractionRepositoryPort`` 的真实（PostgreSQL）实现。docs/rebuild/08 stage 08 T12。

``SqlExtractionRepository`` 在构造时绑定 ``tenant_id``/``document_id``/``lease_owner``
（`jianti_domains.ingestion.ports` 模块 docstring「一个方法＝一个事务，且领域层永远拿不到
``Session``」一节的具体落地）——**14 个方法没有一个接受 ``Session`` 参数**，每个方法自己
``async with session_scope() as session: ...``，正常退出即提交，异常退出即回滚
（``jianti_adapters.db.session.session_scope`` 的语义）。写方法在事务内的第一条语句是
``lease.assert_lease(...)``（``lease_owner is None`` 时跳过——对应旧实现
``if (workerId) { assertLease(...) }`` 的同一条分支）；`claim`/`activate_run`/`renew_lease`/
`release_lease` 四个方法本身就是"围绕这一把租约做操作"，``lease_owner`` 在这四个方法里不是
可选参数（见 ``_require_lease_owner`` 的说明），不适用"跳过断言"这条规则。

进度发布（SSE/Redis）在 Task 13 才有真正的基础设施；这里先定义一个最小 ``Protocol`` 占位
（``ProgressPublisher``），``progress=None`` 时每个"提交之后本该发一次事件"的地方都是
纯粹的 no-op，不是错误——**只在事务提交成功之后才调用**，租约丢失导致的回滚路径永远不会
走到发布这一步（这也是 Port docstring「没有 ``ProgressPort``」一节强调的结构性保证）。
"""

from __future__ import annotations

from collections.abc import Mapping, Sequence
from datetime import datetime, timedelta
from typing import Any, Final, Protocol
from uuid import UUID, uuid4

from sqlalchemy import ColumnElement, delete, select, text, true, tuple_, update
from sqlalchemy.dialects.postgresql import insert as pg_insert
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession

from jianti_adapters.db.models.bank import (
    Question,
    QuestionAsset,
    QuestionExtractionVariant,
    QuestionMaterial,
    QuestionRegion,
    QuestionTag,
    Tag,
    TagCatalog,
)
from jianti_adapters.db.models.billing import TenantSettings
from jianti_adapters.db.models.ingestion import (
    Document,
    DocumentImage,
    DocumentJob,
    DocumentSection,
    ExtractionRun,
    Page,
)
from jianti_adapters.db.session import session_scope
from jianti_adapters.queue import lease
from jianti_adapters.queue.circuit import reset_extraction_failure_streak
from jianti_adapters.queue.progress import progress_percent
from jianti_core.config import settings
from jianti_core.time import now
from jianti_core.types import PLATFORM_TENANT_ID
from jianti_domains.enums import (
    AnswerSource,
    ContentKind,
    DocumentJobStatus,
    ExtractionAgreement,
    ExtractionRunStatus,
    ExtractionVariantSource,
    LooseImageStatus,
    MaterialOrigin,
    QuestionStatus,
    RegionSource,
)
from jianti_domains.ingestion.integrity import (
    DocumentIntegrity,
    PendingImage,
    SectionIntegrity,
    build_integrity,
)
from jianti_domains.ingestion.loose_images import (
    ExistingLooseImage,
    plan_loose_image_replacement,
    resolve_candidates,
)
from jianti_domains.ingestion.parse_result_json import deserialize_parse_result
from jianti_domains.ingestion.ports import (
    ActiveRun,
    ClaimOutcome,
    CompletedRun,
    ExtractionContext,
    LooseImageDraft,
    MaterialDraft,
    PersistedQuestion,
    QuestionDraft,
    SectionRow,
    SourcePage,
    TerminalDecision,
)
from jianti_domains.ingestion.regions import main_box_region, plan_region_replacement
from jianti_domains.ingestion.schema import ParsedDocumentMeta, ParsedSection

#: finalize() 之后 document_jobs.finished_at 只在任务真的到了终态时才盖章——
#: retry_wait/paused 都还会被重新调度，不是"完工"。
_JOB_TERMINAL_STATUSES = frozenset({DocumentJobStatus.COMPLETE, DocumentJobStatus.FAILED})

#: documents 元数据回填的取值边界（docs/rebuild/08 T12 brief）：year 是"看起来像一个真实
#: 年份"的粗校验（不是任何日历系统的精确边界），exam_type/region/school 的长度上限照抄
#: 旧系统同名字段的列宽，防止模型幻觉输出的超长字符串把这几个展示用短字段撑爆。
_MIN_SOURCE_YEAR = 1900
_MAX_SOURCE_YEAR = 2200
_MAX_EXAM_TYPE_LEN = 80
_MAX_REGION_LEN = 80
_MAX_SCHOOL_LEN = 120

#: fix round 1, finding 1 —— page_number != 1 的 extraction_runs 占位行永远不会被
#: activate_run() 真正激活（那个函数恒以 page_number=1 调用，见 assemble_extraction_
#: request），provider/model 两列又是 NOT NULL（db/models/ingestion.py::ExtractionRun），
#: 没有真实值可写。这两个字符串只是"这一行是占位符,不是任何一次真实模型调用"的自证
#: 标记——刻意选得和三个真实协议值（jianti_domains.model_calls.ModelProtocol：
#: "openai-chat-completions"/"openai-responses"/"anthropic-messages"）与真实模型名毫无
#: 相似之处,不会被误当成一条真实记录来解读。
_PLACEHOLDER_PROVIDER = "pending"
_PLACEHOLDER_MODEL = "pending"

#: 10e：把一张待绑定图片退回「还没处理」的列值——绑定的目标（题 / 材料 / 建出的图）要被删掉时用，不留一个
#: ``bound`` 却指着虚空的状态；``unbindLooseImage`` 也用它。``updated_at`` 由调用点一并写。公开名：
#: ``jianti_api`` 的几个删除端点共用这一份。
UNDECIDED_LOOSE_IMAGE: Final[Mapping[str, Any]] = {
    "status": LooseImageStatus.PENDING,
    "bound_question_id": None,
    "bound_material_id": None,
    "bound_asset_id": None,
    "decided_by": None,
    "decided_at": None,
}


class ProgressPublisher(Protocol):
    """Task 13（Redis ``ProgressBus``）落地前的占位形状——真实实现到时候原样满足这个

    Protocol，装配层（Task 14）把它传进 ``SqlExtractionRepository(progress=...)`` 即可，
    这个文件不需要再改。
    """

    async def publish(
        self,
        *,
        tenant_id: UUID,
        document_id: UUID,
        phase: str | None = None,
        message: str | None = None,
        **extra: Any,
    ) -> None: ...


class SqlExtractionRepository:
    """``ExtractionRepositoryPort`` 的真实实现。见模块 docstring。"""

    def __init__(
        self,
        *,
        tenant_id: UUID,
        document_id: UUID,
        lease_owner: str | None,
        progress: ProgressPublisher | None = None,
    ) -> None:
        self._tenant_id = tenant_id
        self._document_id = document_id
        self._lease_owner = lease_owner
        self._progress = progress

    async def _publish(self, *, phase: str | None = None, message: str | None = None, **extra: Any) -> None:
        if self._progress is None:
            return
        await self._progress.publish(
            tenant_id=self._tenant_id, document_id=self._document_id, phase=phase, message=message, **extra
        )

    def _require_lease_owner(self, method: str) -> str:
        """``claim``/``activate_run``/``renew_lease``/``release_lease`` 四个方法本身就是

        在操作某一把具名租约——``lease_owner=None``（"这次调用没有 worker 持有租约"）对
        它们没有意义，T10 的 ``lease.claim_job``/``renew_lease``/``release_lease`` 签名
        本身也要求 ``worker_id: str``（不是 ``str | None``），而 ``activate_run`` 写出的
        ``status='running'`` 行受迁移 0005 的 ``ck_extraction_runs_running_has_lease``
        约束、``lease_owner`` 不允许为 NULL（终审复核 new minor D）。构造时没绑定真实
        worker id 却调用这四个方法是调用方的编程错误，这里大声拒绝而不是静默传一个哨兵
        字符串下去、或者等一句晦涩的 CHECK 违约。
        """
        if self._lease_owner is None:
            raise ValueError(f"SqlExtractionRepository.{method}() 需要构造时绑定非 None 的 lease_owner")
        return self._lease_owner

    # ── 只读 ──────────────────────────────────────────────────────

    async def load_context(self) -> ExtractionContext:
        async with session_scope() as session:
            document = (
                await session.execute(select(Document).where(Document.id == self._document_id))
            ).scalar_one()
            job = (
                await session.execute(
                    select(DocumentJob.profile_id).where(DocumentJob.document_id == self._document_id)
                )
            ).scalar_one_or_none()
            page_rows = (
                await session.execute(
                    select(Page).where(Page.document_id == self._document_id).order_by(Page.page_number)
                )
            ).scalars().all()
            section_rows = (
                await session.execute(
                    select(DocumentSection)
                    .where(DocumentSection.document_id == self._document_id)
                    .order_by(DocumentSection.ordinal)
                )
            ).scalars().all()
            approved_rows = (
                await session.execute(
                    select(Question.section_id, Question.number).where(
                        Question.document_id == self._document_id,
                        Question.status == QuestionStatus.APPROVED,
                    )
                )
            ).all()
            # 租户标签目录——normalize.py::_normalize_tags 用它做白名单过滤，空集合会让
            # 模型输出的每一个标签都被丢弃。08 阶段还没有"按学科/学段精确匹配"需要的
            # grade → stage 换算（tag_catalog.stage 与 documents.grade 不是同一个词表，
            # 换算函数不在本任务范围内），这里退而求其次：整个租户的标签目录全量放行，
            # 比返回空集合（=完全不打标签）更接近"能用"，代价是不按学科/学段精确过滤——
            # 见任务报告 concerns 一节。
            # 阶段 14 D2：平台租户 ∪ 本租户的目录行，已停用的不放行。
            tag_rows = (
                (
                    await session.execute(
                        select(TagCatalog.name)
                        .where(
                            TagCatalog.tenant_id.in_([self._tenant_id, PLATFORM_TENANT_ID]),
                            TagCatalog.retired_at.is_(None),
                        )
                        .distinct()
                    )
                )
                .scalars()
                .all()
            )

        pages = tuple(
            SourcePage(
                id=p.id,
                page_number=p.page_number,
                storage_key=p.storage_key,
                width=p.width,
                height=p.height,
                # pages 表没有字节数列；assemble_extraction_request()（Task 8，已提交）
                # 需要真实大小时自己调 StoragePort.stat()，不读这个字段——0 只是一个
                # "未知"哨兵，不是被下游当真使用的值。见 tests/integration/
                # test_extraction_repository.py 顶部对这条判断的引用。
                byte_size=0,
                text_layer=p.text_layer,
                image_hypotheses=p.image_hypotheses,
            )
            for p in page_rows
        )
        sections = tuple(SectionRow(id=s.id, ordinal=s.ordinal, label=s.label) for s in section_rows)
        approved_keys = frozenset((row.section_id, row.number) for row in approved_rows)

        return ExtractionContext(
            tenant_id=self._tenant_id,
            document_id=self._document_id,
            document_name=document.name,
            page_count=document.page_count,
            subject=document.subject,
            grade=document.grade,
            content_kind=document.content_kind,
            created_by=document.created_by,
            profile_id=job,
            pages=pages,
            sections=sections,
            approved_keys=approved_keys,
            allowed_tags=tuple(tag_rows),
            text_parse_result=deserialize_parse_result(document.text_parse_result),
        )

    async def find_completed_run(self, idempotency_key: str) -> CompletedRun | None:
        async with session_scope() as session:
            row = (
                await session.execute(
                    select(
                        ExtractionRun.id, ExtractionRun.provider, ExtractionRun.model, ExtractionRun.raw_json
                    ).where(
                        ExtractionRun.idempotency_key == idempotency_key,
                        ExtractionRun.status == ExtractionRunStatus.COMPLETE,
                    )
                )
            ).first()
        if row is None:
            return None
        return CompletedRun(run_id=row.id, provider=row.provider, model=row.model, raw_json=row.raw_json)

    async def load_integrity(self) -> DocumentIntegrity:
        async with session_scope() as session:
            doc_row = (
                await session.execute(
                    text(
                        "SELECT tenant_id, page_count, page_numbers "
                        "FROM document_integrity WHERE document_id = :id"
                    ),
                    {"id": str(self._document_id)},
                )
            ).mappings().one()

            # document_integrity 视图的 complete_pages 只是一个计数（0002_invariants.py
            # 的 LATERAL 子查询用 count(DISTINCT page_number)），不是"哪些页码完成了"的
            # 列表——DocumentIntegrity.complete_page_numbers 需要的正是后者（供
            # incomplete_page_numbers 这个 property 用集合差算出"存了但没完成"的页）。
            # 这里绕过视图，直接对 extraction_runs 查真实的页码集合，而不是从视图的计数
            # 反推一个 range(1, count+1) 的近似值——重试场景下完成的页码不一定是从 1
            # 开始连续的（比如第 1 页还在重试、第 2 页先跑完了）。
            complete_page_numbers = (
                await session.execute(
                    text(
                        "SELECT DISTINCT page_number FROM extraction_runs "
                        "WHERE document_id = :id AND status = 'complete' AND page_number IS NOT NULL "
                        "ORDER BY page_number"
                    ),
                    {"id": str(self._document_id)},
                )
            ).scalars().all()

            section_rows = (
                await session.execute(
                    text(
                        "SELECT section_id, ordinal, label, is_question_section, numbers, invalid_numbers "
                        "FROM document_section_integrity WHERE document_id = :id ORDER BY ordinal"
                    ),
                    {"id": str(self._document_id)},
                )
            ).mappings().all()
            # 10e（决策 33）：还没处理的待绑定图片——视图之外单独一条查询，视图（迁移 0002）不动。
            pending_rows = (
                await session.execute(
                    select(DocumentImage.id, DocumentImage.page_number).where(
                        DocumentImage.document_id == self._document_id,
                        DocumentImage.status == LooseImageStatus.PENDING,
                    )
                )
            ).all()

        sections = tuple(
            SectionIntegrity(
                section_id=r["section_id"],
                ordinal=r["ordinal"],
                label=r["label"],
                is_question_section=r["is_question_section"],
                numbers=tuple(sorted(r["numbers"] or ())),
                invalid_numbers=tuple(r["invalid_numbers"] or ()),
            )
            for r in section_rows
        )
        return build_integrity(
            document_id=self._document_id,
            tenant_id=doc_row["tenant_id"],
            page_count=doc_row["page_count"],
            stored_page_numbers=tuple(doc_row["page_numbers"] or ()),
            complete_page_numbers=tuple(complete_page_numbers),
            sections=sections,
            pending_images=[PendingImage(id=row.id, page_number=row.page_number) for row in pending_rows],
        )

    async def load_stored_diagnostics(self) -> Mapping[str, Any] | None:
        async with session_scope() as session:
            raw_json = (
                await session.execute(
                    select(ExtractionRun.raw_json).where(
                        ExtractionRun.document_id == self._document_id, ExtractionRun.page_number == 1
                    )
                )
            ).scalar_one_or_none()
        return raw_json

    async def has_approved_questions(self) -> bool:
        """`EXISTS` 语义的一条 `LIMIT 1` 查询——见 Port 方法 docstring：这是失败路径上

        的一次额外查询，只需要布尔值，不复用 `load_integrity()` 那条跨视图联查。
        `status = 'approved'` 与 04 阶段 `documents_failed_unapproves` 触发器自己的
        `WHERE ... AND status = 'approved'` 逐字对齐。
        """
        async with session_scope() as session:
            row = (
                await session.execute(
                    select(Question.id)
                    .where(
                        Question.document_id == self._document_id,
                        Question.status == QuestionStatus.APPROVED,
                    )
                    .limit(1)
                )
            ).first()
        return row is not None

    # ── 写：各自独立事务 ──────────────────────────────────────────

    async def claim(self) -> ClaimOutcome:
        worker_id = self._require_lease_owner("claim")
        # claim() 本身就是"尝试成为持有者"的动作——它不可能先断言自己已经持有租约
        # （此刻 document_jobs.status 多半还是 'queued'，不是 'processing'），所以这里
        # 不套用其余写方法"第一条语句是 assert_lease"的通用规则，直接委托给 T10 的
        # claim_job（它自己的第一条语句是咨询锁，见该函数 docstring）。
        async with session_scope() as session:
            moment = now()
            claimed = await lease.claim_job(session, self._document_id, worker_id=worker_id, now=moment)

            if claimed is not None:
                return ClaimOutcome(claimed=True, attempt=claimed.attempt, reason="claimed")

            # claim_job 返回 None 不说明具体原因（行不存在 / status 不是 queued /
            # 租户暂停 / 无并发余量四种之一），这里补一次轻量诊断查询——不影响"没领到"
            # 这个结果本身，只是让 ClaimOutcome.reason 尽量准确。
            row = (
                await session.execute(
                    select(DocumentJob.status, DocumentJob.attempt, TenantSettings.extraction_paused)
                    .select_from(DocumentJob)
                    .outerjoin(TenantSettings, TenantSettings.tenant_id == DocumentJob.tenant_id)
                    .where(DocumentJob.document_id == self._document_id)
                )
            ).first()

        if row is None:
            return ClaimOutcome(claimed=False, attempt=0, reason="gone")
        if row.status != DocumentJobStatus.QUEUED:
            return ClaimOutcome(claimed=False, attempt=row.attempt, reason="not_queued")
        if row.extraction_paused:
            return ClaimOutcome(claimed=False, attempt=row.attempt, reason="paused")
        return ClaimOutcome(claimed=False, attempt=row.attempt, reason="no_capacity")

    async def activate_run(
        self,
        *,
        idempotency_key: str,
        page_id: UUID | None,
        page_number: int,
        profile_id: UUID,
        provider: str,
        model: str,
    ) -> ActiveRun:
        # 终审复核 new minor D：这个方法**无条件**写 status='running' 且
        # lease_expires_at 非空,所以 lease_owner 也必须非空——否则写出来的行会直接撞
        # 迁移 0005 的 ck_extraction_runs_running_has_lease（"status <> 'running' OR
        # (lease_owner IS NOT NULL AND lease_expires_at IS NOT NULL)"）。今天不可达
        # （唯一调用方 assemble_extraction_request 只在 worker 里跑，永远带着真实租约），
        # 但 08b 的第二条解析路径很容易顺手用"HTTP 路由不带租约"那种构造方式调到这里。
        # 与 claim/renew_lease/release_lease 共用同一个 _require_lease_owner 守卫：
        # 先大声报出"这个方法要求持有租约"，而不是让一句晦涩的 Postgres CHECK 违约
        # 成为第一个信号。
        worker_id = self._require_lease_owner("activate_run")
        async with session_scope() as session:
            await lease.assert_lease(session, self._document_id, worker_id, now=now())

            moment = now()
            lease_expires_at = moment + timedelta(seconds=settings.extraction_lease_seconds)
            stmt = (
                pg_insert(ExtractionRun)
                .values(
                    id=uuid4(),
                    tenant_id=self._tenant_id,
                    document_id=self._document_id,
                    page_id=page_id,
                    page_number=page_number,
                    model_profile_id=profile_id,
                    provider=provider,
                    model=model,
                    status=ExtractionRunStatus.RUNNING,
                    attempt=1,
                    idempotency_key=idempotency_key,
                    lease_owner=worker_id,
                    lease_expires_at=lease_expires_at,
                    created_at=moment,
                )
                .on_conflict_do_update(
                    index_elements=[ExtractionRun.idempotency_key],
                    set_={
                        "status": ExtractionRunStatus.RUNNING,
                        # 复用同一个正在重试的行，不是无脑重置成 1——第几次尝试这个
                        # 信息本身有诊断价值。引用 excluded 之外的、冲突行自己的当前值。
                        "attempt": ExtractionRun.__table__.c.attempt + 1,
                        "raw_json": None,
                        "error": None,
                        "error_code": None,
                        "lease_owner": worker_id,
                        "lease_expires_at": lease_expires_at,
                        "finished_at": None,
                    },
                )
                .returning(ExtractionRun.id, ExtractionRun.attempt)
            )
            row = (await session.execute(stmt)).one()
        return ActiveRun(run_id=row.id, attempt=row.attempt)

    async def ensure_sections(self, sections: Sequence[ParsedSection]) -> Mapping[str, UUID]:
        result: dict[str, UUID] = {}
        async with session_scope() as session:
            if self._lease_owner is not None:
                await lease.assert_lease(session, self._document_id, self._lease_owner, now=now())

            moment = now()
            for section in sections:
                # ON CONFLICT (document_id, ordinal) DO UPDATE——绝不 DELETE。
                # questions.section_id 是 ondelete=RESTRICT，「先删节再建节」会撞 FK；
                # 按 ordinal 覆盖同一行意味着重跑时 approved 题目仍然落在同一个
                # section_id 上，(document_id, section_id, number) 唯一键因此还能命中它
                # ——approved 保护的第二至四层（persist_question/finish_run 的跳过逻辑）
                # 靠的正是这一点。
                stmt = (
                    pg_insert(DocumentSection)
                    .values(
                        id=uuid4(),
                        tenant_id=self._tenant_id,
                        document_id=self._document_id,
                        ordinal=section.ordinal,
                        label=section.label,
                        subject=section.subject,
                        is_question_section=section.is_question_section,
                        page_from=section.page_from,
                        page_to=section.page_to,
                        created_at=moment,
                        updated_at=moment,
                    )
                    .on_conflict_do_update(
                        index_elements=[DocumentSection.document_id, DocumentSection.ordinal],
                        set_={
                            "label": section.label,
                            "subject": section.subject,
                            "is_question_section": section.is_question_section,
                            "page_from": section.page_from,
                            "page_to": section.page_to,
                            "updated_at": moment,
                        },
                    )
                    .returning(DocumentSection.id, DocumentSection.label)
                )
                row = (await session.execute(stmt)).one()
                result[row.label] = row.id
        return result

    async def write_stream_meta(
        self, *, question_total: int, meta: ParsedDocumentMeta, content_kind: ContentKind | None
    ) -> None:
        message = f"共 {question_total} 题，开始识别"
        async with session_scope() as session:
            if self._lease_owner is not None:
                await lease.assert_lease(session, self._document_id, self._lease_owner, now=now())
            moment = now()
            await session.execute(
                update(DocumentJob)
                .where(DocumentJob.document_id == self._document_id)
                .values(
                    question_total=question_total,
                    stream_phase="receiving",
                    stream_message=message,
                    last_stream_event_at=moment,
                    updated_at=moment,
                )
            )
            # content_kind 为 None 时不写——降级情形下没有可信的判定结果，不该用「不知道」
            # 覆盖掉这份文档此刻已经有的值（比如重跑一份此前判定过的文档）。
            if content_kind is not None:
                await session.execute(
                    update(Document)
                    .where(Document.id == self._document_id)
                    .values(content_kind=content_kind, updated_at=moment)
                )
        await self._publish(phase="receiving", message=message, question_total=question_total)

    async def write_progress(self, *, phase: str, message: str) -> None:
        async with session_scope() as session:
            if self._lease_owner is not None:
                await lease.assert_lease(session, self._document_id, self._lease_owner, now=now())
            moment = now()
            await session.execute(
                update(DocumentJob)
                .where(DocumentJob.document_id == self._document_id)
                .values(
                    stream_phase=phase,
                    stream_message=message,
                    last_stream_event_at=moment,
                    updated_at=moment,
                )
            )
        await self._publish(phase=phase, message=message)

    @staticmethod
    async def _upsert_extraction_variant(
        session: AsyncSession,
        *,
        tenant_id: UUID,
        question_id: UUID,
        source: ExtractionVariantSource,
        payload: dict[str, Any],
        agreement: ExtractionAgreement,
        field_diff: list[Any] | None,
        answer_source: AnswerSource | None,
        moment: datetime,
    ) -> None:
        """``persist_question()`` 私有的一步——两条路径（source=vision 恒写，
        source=text 视 ``draft.text_variant_payload`` 是否存在而定）共用同一段 upsert
        逻辑，避免"改一处忘了改另一处"。写成 ``@staticmethod``（``tenant_id`` 显式传参
        而不是读 ``self._tenant_id``）只是为了不必要地放宽它能碰到的实例属性。
        """
        stmt = (
            pg_insert(QuestionExtractionVariant)
            .values(
                id=uuid4(),
                tenant_id=tenant_id,
                question_id=question_id,
                source=source,
                payload=payload,
                agreement=agreement,
                field_diff=field_diff,
                answer_source=answer_source,
                created_at=moment,
                updated_at=moment,
            )
            .on_conflict_do_update(
                index_elements=[QuestionExtractionVariant.question_id, QuestionExtractionVariant.source],
                set_={
                    "payload": payload,
                    "agreement": agreement,
                    "field_diff": field_diff,
                    "answer_source": answer_source,
                    "updated_at": moment,
                },
            )
        )
        await session.execute(stmt)

    async def _replace_auto_regions(
        self, session: AsyncSession, *, question_id: UUID, draft: QuestionDraft, moment: datetime
    ) -> None:
        """docs/rebuild/10d §1.2（决策 29）+ 10e §2.2（决策 35）：自动框落库，题面框与答案区
        **按 part 分别处理**。

        规则在 ``jianti_domains.ingestion.regions.plan_region_replacement``：
        - ``draft.regions`` 为空：这次识题没有位置数据（视觉独有、扫描件、10d 之前上传的文档），
          **不动**该题已有的任何 region——不能因为这次没算出位置就抹掉上一次的框。
        - 某个 part 已有 ``manual`` region：教师画过或拖过，这个 part 一行都不动（与 approved 保护同一思路）。
        - 其余 part 删掉它的 ``auto_*`` region 再插入新的；题目的主框只跟**题面**的首个框同步——与
          ``PUT /questions/{id}/regions`` 的「主页面/主框 = 第一个题面 region」同一条不变量。

        只在「非 approved」分支里调用：approved 题整题跳过是调用方已经做了的判断。
        """
        if not draft.regions:
            return
        manual_parts = set(
            (
                await session.execute(
                    select(QuestionRegion.part)
                    .where(
                        QuestionRegion.question_id == question_id,
                        QuestionRegion.source == RegionSource.MANUAL,
                    )
                    .distinct()
                )
            ).scalars()
        )
        plan = plan_region_replacement(draft.regions, manual_parts)
        if not plan:
            return
        # 显式核心 DELETE 先执行：ORM 的 flush 会先发 INSERT 后发 DELETE，同页号重建会撞上
        # ``UniqueConstraint(question_id, page_number, part)``（与 regions 端点同一个坑）。
        await session.execute(
            delete(QuestionRegion).where(
                QuestionRegion.question_id == question_id,
                QuestionRegion.source != RegionSource.MANUAL,
                QuestionRegion.part.in_(list(plan)),
            )
        )
        for part, regions in plan.items():
            for position, region in enumerate(regions):
                session.add(
                    QuestionRegion(
                        tenant_id=self._tenant_id,
                        question_id=question_id,
                        page_id=region.page_id,
                        page_number=region.page_number,
                        bbox=dict(region.bbox),
                        position=position,
                        source=region.source,
                        part=part,
                        created_at=moment,
                    )
                )
        main_box = main_box_region(plan)
        if main_box is not None:
            await session.execute(
                update(Question).where(Question.id == question_id).values(bbox=dict(main_box.bbox))
            )

    async def persist_question(
        self, draft: QuestionDraft, *, completed: Sequence[Mapping[str, str]]
    ) -> PersistedQuestion:
        async with session_scope() as session:
            if self._lease_owner is not None:
                await lease.assert_lease(session, self._document_id, self._lease_owner, now=now())

            # FOR UPDATE：锁住这一行（或锁"无行"，等价于不锁）直到本事务结束，防止一个
            # 并发的人工审核请求在这次 SELECT 之后、我们据此做出的决定提交之前，把这道题
            # 判定成 approved——那样会让下面的"未 approved 分支"用陈旧的判断覆盖掉刚刚
            # approved 的内容,是 approved 保护这条不变量在并发下唯一可能失守的缝隙。
            existing = (
                await session.execute(
                    select(Question.id, Question.status)
                    .where(
                        Question.document_id == self._document_id,
                        Question.section_id == draft.section_id,
                        Question.number == draft.number,
                    )
                    .with_for_update()
                )
            ).first()

            if existing is not None and existing.status == QuestionStatus.APPROVED:
                skipped = True
                question_id = existing.id
            else:
                skipped = False
                moment = now()
                options_payload = [dict(option) for option in draft.options]
                bbox_payload = dict(draft.bbox)
                question_stmt = (
                    pg_insert(Question)
                    .values(
                        id=uuid4(),
                        tenant_id=self._tenant_id,
                        document_id=self._document_id,
                        section_id=draft.section_id,
                        number=draft.number,
                        type=draft.type,
                        stem=draft.stem,
                        options=options_payload,
                        answer=draft.answer,
                        analysis=draft.analysis,
                        answer_status=draft.answer_status,
                        page_number=draft.page_number,
                        bbox=bbox_payload,
                        status=draft.status,
                        needs_human_review=draft.needs_human_review,
                        confidence=draft.confidence,
                        score=draft.score,
                        created_at=moment,
                        updated_at=moment,
                    )
                    .on_conflict_do_update(
                        index_elements=[Question.document_id, Question.section_id, Question.number],
                        set_={
                            "type": draft.type,
                            "stem": draft.stem,
                            "options": options_payload,
                            "answer": draft.answer,
                            "analysis": draft.analysis,
                            "answer_status": draft.answer_status,
                            "page_number": draft.page_number,
                            # 10d：草稿没有主框（管道恒给 ``{}``）时不覆盖——主框是「第一个 region」
                            # 的同步值（regions 端点 / ``_replace_auto_regions``），重新识别不该抹掉
                            # 教师框出来的主框。
                            **({"bbox": bbox_payload} if bbox_payload else {}),
                            "status": draft.status,
                            "needs_human_review": draft.needs_human_review,
                            "confidence": draft.confidence,
                            "score": draft.score,
                            "updated_at": moment,
                        },
                    )
                    .returning(Question.id)
                )
                question_id = (await session.execute(question_stmt)).scalar_one()

                # DELETE + 重新 INSERT question_assets——比对旧资产做差集简单得多，且
                # asset_id 每次由 service.py 的裁剪循环重新 uuid4()，不会与被删的旧行冲突。
                # 10e：教师把待绑定图片绑到这道题时建出的那张图**不删**——那是教师的决定（document_images
                # 仍是 bound、指着它），重新识别不能让它消失。
                bound_asset_ids = select(DocumentImage.bound_asset_id).where(
                    DocumentImage.document_id == self._document_id,
                    DocumentImage.bound_question_id == question_id,
                    DocumentImage.bound_asset_id.is_not(None),
                )
                await session.execute(
                    delete(QuestionAsset).where(
                        QuestionAsset.question_id == question_id, QuestionAsset.id.not_in(bound_asset_ids)
                    )
                )
                for asset in draft.assets:
                    session.add(
                        QuestionAsset(
                            id=asset.asset_id,
                            tenant_id=self._tenant_id,
                            question_id=question_id,
                            page_id=asset.page_id,
                            kind=asset.kind,
                            role=asset.role,
                            option_key=asset.option_key,
                            label=asset.label,
                            source_key=asset.source_key,
                            crop_key=asset.crop_key,
                            source=asset.source,
                            native_width=asset.native_width,
                            native_height=asset.native_height,
                            bbox=dict(asset.bbox),
                            position=asset.position,
                            created_at=moment,
                        )
                    )

                # DELETE + 重新关联 tags——同一套"非 approved 就整体替换"语义，与
                # question_assets 的处理方式一致。tags 表按 (tenant_id, name) 去重复用
                # （同一个标签字符串跨题目共享同一行），question_tags 只是关联表。
                await session.execute(delete(QuestionTag).where(QuestionTag.question_id == question_id))
                for tag_name in draft.tags:
                    tag_stmt = (
                        pg_insert(Tag)
                        .values(id=uuid4(), tenant_id=self._tenant_id, name=tag_name, created_at=moment)
                        .on_conflict_do_update(
                            index_elements=[Tag.tenant_id, Tag.name],
                            # ON CONFLICT DO NOTHING 不支持 RETURNING 拿到已存在行的 id
                            # （不执行任何动作的分支没有"受影响的行"可以 RETURNING），
                            # 用一个无副作用的自我赋值 DO UPDATE 换取 RETURNING 能用。
                            set_={"name": tag_name},
                        )
                        .returning(Tag.id)
                    )
                    tag_id = (await session.execute(tag_stmt)).scalar_one()
                    session.add(
                        QuestionTag(tenant_id=self._tenant_id, question_id=question_id, tag_id=tag_id)
                    )

                await self._replace_auto_regions(session, question_id=question_id, draft=draft, moment=moment)

                # 两条路径各占一行 (question_id, source)，各自视 payload 是否存在决定
                # 要不要写这一行——08/08b 的 vision_only/both_agree/conflict 情形恒有
                # vision 一侧,但 text_only（路径 A 找到、视觉从未发出对应 question 事件）
                # 完全没有 vision 内容,vision_variant_payload 此时是 None，不该硬写一行
                # 空壳记录。agreement/field_diff 是"这次比较"的结果，不专属于某一条
                # 路径，两行取值相同。
                field_diff = list(draft.field_diff) if draft.field_diff is not None else None
                if draft.vision_variant_payload is not None:
                    await self._upsert_extraction_variant(
                        session,
                        tenant_id=self._tenant_id,
                        question_id=question_id,
                        source=ExtractionVariantSource.VISION,
                        payload=dict(draft.vision_variant_payload),
                        agreement=draft.agreement,
                        field_diff=field_diff,
                        answer_source=draft.answer_source,
                        moment=moment,
                    )
                if draft.text_variant_payload is not None:
                    await self._upsert_extraction_variant(
                        session,
                        tenant_id=self._tenant_id,
                        question_id=question_id,
                        source=ExtractionVariantSource.TEXT,
                        payload=dict(draft.text_variant_payload),
                        agreement=draft.agreement,
                        field_diff=field_diff,
                        answer_source=draft.answer_source,
                        moment=moment,
                    )

            # 无论是否命中 approved 跳过分支，进度（已识别到第几题）都要往前走——否则
            # 一份"全是 approved 题目"的重跑会让题号计数永远卡在 0，被误判成"缺失"。
            progress_moment = now()
            question_total = (
                await session.execute(
                    update(DocumentJob)
                    .where(DocumentJob.document_id == self._document_id)
                    .values(
                        completed_question_numbers=[dict(marker) for marker in completed],
                        stream_phase="receiving",
                        last_stream_event_at=progress_moment,
                        updated_at=progress_moment,
                    )
                    .returning(DocumentJob.question_total)
                )
            ).scalar_one_or_none()

        # 带上结构化的题号/完成数/总数/百分比——`ProgressBus` 据此判成 `question` 事件，审核台才能
        # 逐题显示「第 N 题 ✓」和百分比（docs/rebuild/10 验收「逐题进度可见，百分比正确」）。之前只发
        # 一句文案、判成 `phase`，而 SSE 只在建连时发一次快照，题号与百分比在流里根本拿不到。
        completed_count = len(completed)
        progress: dict[str, Any] = {"number": draft.number, "completed_count": completed_count}
        message = f"已识别 {completed_count} 题"
        if question_total:
            progress["total"] = question_total
            progress["percent"] = progress_percent(completed_count, question_total)
            # 与服务层 ``write_progress`` 的「已识别 N/总数 题」同一写法（10d §五：进度文案统一）。
            message = f"已识别 {completed_count}/{question_total} 题"
        await self._publish(phase="receiving", message=message, **progress)
        return PersistedQuestion(question_id=question_id, skipped_because_approved=skipped)

    async def replace_materials(self, materials: Sequence[MaterialDraft]) -> None:
        """docs/rebuild/10d §三：删掉本文档所有**非人工**材料（成员题的 ``material_id`` 随 FK 置空），
        再插入这一次的材料并挂上成员题。挂在教师建的材料（``manual``）下的题一律不动。"""
        async with session_scope() as session:
            if self._lease_owner is not None:
                await lease.assert_lease(session, self._document_id, self._lease_owner, now=now())
            automatic = select(QuestionMaterial.id).where(
                QuestionMaterial.tenant_id == self._tenant_id,
                QuestionMaterial.document_id == self._document_id,
                QuestionMaterial.origin != MaterialOrigin.MANUAL,
            )
            # FK 的 SET NULL 只清 ``material_id``；``material_order`` 要自己清，否则留下一个指向虚空的序号。
            await session.execute(
                update(Question)
                .where(Question.material_id.in_(automatic))
                .values(material_id=None, material_order=None)
            )
            # 10e：绑图会把材料转成 manual（``bindLooseImage``），正常走不到这里；万一有图绑在一则将被删掉的
            # 自动材料上，它建出的 material_assets 行会随材料级联删掉——把那张待绑定图片退回 pending，
            # 不留一个「已绑定、却绑在虚空上」的状态（紧接着的 ``replace_loose_images`` 会按本次结果刷新它）。
            await session.execute(
                update(DocumentImage)
                .where(
                    DocumentImage.document_id == self._document_id,
                    DocumentImage.bound_material_id.in_(automatic),
                )
                .values(**UNDECIDED_LOOSE_IMAGE, updated_at=now())
            )
            await session.execute(
                delete(QuestionMaterial).where(
                    QuestionMaterial.tenant_id == self._tenant_id,
                    QuestionMaterial.document_id == self._document_id,
                    QuestionMaterial.origin != MaterialOrigin.MANUAL,
                )
            )
            if not materials:
                return
            manual_ids = select(QuestionMaterial.id).where(
                QuestionMaterial.document_id == self._document_id,
                QuestionMaterial.origin == MaterialOrigin.MANUAL,
            )
            moment = now()
            for material in materials:
                material_id = uuid4()
                session.add(
                    QuestionMaterial(
                        id=material_id,
                        tenant_id=self._tenant_id,
                        document_id=self._document_id,
                        section_id=material.section_id,
                        ordinal=material.ordinal,
                        content=material.content,
                        page_number=material.page_number,
                        regions=[dict(region) for region in material.regions],
                        origin=material.origin,
                        created_at=moment,
                        updated_at=moment,
                    )
                )
                await session.flush()
                for order, number in enumerate(material.member_numbers):
                    await session.execute(
                        update(Question)
                        .where(
                            Question.document_id == self._document_id,
                            Question.section_id == material.section_id,
                            Question.number == number,
                            (Question.material_id.is_(None)) | Question.material_id.not_in(manual_ids),
                        )
                        .values(material_id=material_id, material_order=order)
                    )

    async def replace_loose_images(self, images: Sequence[LooseImageDraft]) -> None:
        """docs/rebuild/10e §2.2：待绑定图片按这一次识别的结果替换——计划由纯函数
        ``plan_loose_image_replacement`` 给出（已有决定的行保留不动；``pending`` 的原地更新或删除；
        新的插入）。

        更新与删除都再带一次 ``status = 'pending'`` 谓词：计划是按 SELECT 那一刻的状态做的，教师可能恰好在
        这之间点了「绑定」——那一行已经是教师的决定，这里不能改它、更不能删它。候选题在这里按本文档的
        (section_id, number) 解析成题目 id（``resolve_candidates``），解析不到的丢弃。
        """
        async with session_scope() as session:
            if self._lease_owner is not None:
                await lease.assert_lease(session, self._document_id, self._lease_owner, now=now())
            rows = (
                await session.execute(
                    select(
                        DocumentImage.id,
                        DocumentImage.page_number,
                        DocumentImage.image_key,
                        DocumentImage.status,
                    ).where(DocumentImage.document_id == self._document_id)
                )
            ).all()
            existing = [
                ExistingLooseImage(
                    id=row.id, page_number=row.page_number, image_key=row.image_key, status=row.status
                )
                for row in rows
            ]
            plan = plan_loose_image_replacement(existing, images)
            if not (plan.updates or plan.inserts or plan.deletes):
                return
            question_ids = {
                (row.section_id, row.number): row.id
                for row in (
                    await session.execute(
                        select(Question.section_id, Question.number, Question.id).where(
                            Question.document_id == self._document_id
                        )
                    )
                ).all()
            }
            moment = now()
            if plan.deletes:
                await session.execute(
                    delete(DocumentImage).where(
                        DocumentImage.id.in_(list(plan.deletes)),
                        DocumentImage.status == LooseImageStatus.PENDING,
                    )
                )
            for row_id, draft in plan.updates:
                await session.execute(
                    update(DocumentImage)
                    .where(DocumentImage.id == row_id, DocumentImage.status == LooseImageStatus.PENDING)
                    .values(
                        page_id=draft.page_id,
                        bbox=dict(draft.bbox),
                        native_width=draft.native_width,
                        native_height=draft.native_height,
                        reason=draft.reason,
                        candidates=resolve_candidates(draft.candidates, question_ids),
                        updated_at=moment,
                    )
                )
            for draft in plan.inserts:
                session.add(
                    DocumentImage(
                        tenant_id=self._tenant_id,
                        document_id=self._document_id,
                        page_id=draft.page_id,
                        page_number=draft.page_number,
                        image_key=draft.image_key,
                        bbox=dict(draft.bbox),
                        native_width=draft.native_width,
                        native_height=draft.native_height,
                        reason=draft.reason,
                        candidates=resolve_candidates(draft.candidates, question_ids),
                        status=LooseImageStatus.PENDING,
                        created_at=moment,
                        updated_at=moment,
                    )
                )

    async def finish_run(
        self,
        *,
        raw_json: Mapping[str, Any],
        keep: Sequence[tuple[UUID, str]],
        meta: ParsedDocumentMeta,
    ) -> Sequence[str]:
        async with session_scope() as session:
            if self._lease_owner is not None:
                await lease.assert_lease(session, self._document_id, self._lease_owner, now=now())

            # 1) 找出"非 approved 且不在 keep 里"的题目，删除前先收集它们 asset 的
            # crop_key（供调用方尽力清理存储）。keep 为空时不能生成 `NOT IN ()`——那是
            # 合法 SQL 但语义是"谁都不匹配"，会导致本该全删的非 approved 题目一个都删不掉，
            # 明确分支成"删除全部非 approved"。
            stale_condition: ColumnElement[bool]
            if keep:
                stale_condition = tuple_(Question.section_id, Question.number).not_in(list(keep))
            else:
                stale_condition = true()

            stale_ids = (
                await session.execute(
                    select(Question.id).where(
                        Question.document_id == self._document_id,
                        Question.status != QuestionStatus.APPROVED,
                        stale_condition,
                    )
                )
            ).scalars().all()

            dropped_crop_keys: list[str] = []
            if stale_ids:
                dropped_crop_keys = [
                    key
                    for key in (
                        await session.execute(
                            select(QuestionAsset.crop_key).where(
                                QuestionAsset.question_id.in_(stale_ids), QuestionAsset.crop_key.is_not(None)
                            )
                        )
                    )
                    .scalars()
                    .all()
                    if key is not None
                ]
                # 10e：绑在这些题上的待绑定图片退回 pending——题连同绑定时建出的图（随上面的 crop_key
                # 一起清理）要被删掉了，``bound`` 却指着一道不存在的题是个说不通的状态；退回 pending
                # 让教师在审核台上重新决定（入库门槛也会提醒）。
                await session.execute(
                    update(DocumentImage)
                    .where(
                        DocumentImage.document_id == self._document_id,
                        DocumentImage.bound_question_id.in_(stale_ids),
                    )
                    .values(**UNDECIDED_LOOSE_IMAGE, updated_at=now())
                )
                # question_assets.question_id 是 ondelete=CASCADE——删 Question 这一步
                # 数据库自己会级联删掉对应的 question_assets 行，不需要在这里再发一条
                # DELETE FROM question_assets。
                await session.execute(delete(Question).where(Question.id.in_(stale_ids)))

            # 2) 本文档全部 extraction_runs 置 complete；raw_json 只写驱动行
            # （page_number=1）——一份 N 页文档没必要把同一份可能很大的 JSON 存 N 份，
            # 其余行留 NULL。
            moment = now()
            await session.execute(
                update(ExtractionRun)
                .where(ExtractionRun.document_id == self._document_id)
                .values(
                    status=ExtractionRunStatus.COMPLETE,
                    finished_at=moment,
                    raw_json=None,
                    lease_owner=None,
                    lease_expires_at=None,
                )
            )
            await session.execute(
                update(ExtractionRun)
                .where(ExtractionRun.document_id == self._document_id, ExtractionRun.page_number == 1)
                .values(raw_json=dict(raw_json))
            )

            # 3) documents 元数据仅空值回填，永不覆盖已有值——FOR UPDATE 锁住这一行,
            # 避免与另一个并发写者（理论上不该有,但廉价）交错。
            document = (
                await session.execute(
                    select(Document).where(Document.id == self._document_id).with_for_update()
                )
            ).scalar_one()
            self._backfill_document_metadata(document, meta)
            document.updated_at = moment

        return dropped_crop_keys

    @staticmethod
    def _backfill_document_metadata(document: Document, meta: ParsedDocumentMeta) -> None:
        """只填当前为空/NULL 的列，绝不覆盖已有值。year 校验一个粗略的合理范围，

        exam_type/region/school 截断到旧系统同名字段的列宽——模型偶尔会把整段无关文字
        错认成考试类型/地区/学校名，宁可截断也不能让一次识别把这几个展示字段撑爆。
        越界/空值一律视为"这次没有可用的回填值"，不是错误,直接跳过那一列。
        """
        year_in_range = meta.year is not None and _MIN_SOURCE_YEAR <= meta.year <= _MAX_SOURCE_YEAR
        if not document.source_year and year_in_range:
            document.source_year = meta.year
        if not document.source_exam_type and meta.exam_type:
            document.source_exam_type = meta.exam_type[:_MAX_EXAM_TYPE_LEN]
        if not document.source_region and meta.region:
            document.source_region = meta.region[:_MAX_REGION_LEN]
        if not document.source_school and meta.school:
            document.source_school = meta.school[:_MAX_SCHOOL_LEN]

    async def finalize(self, decision: TerminalDecision) -> None:
        async with session_scope() as session:
            if self._lease_owner is not None:
                await lease.assert_lease(session, self._document_id, self._lease_owner, now=now())

            moment = now()

            # documents.status 直接写 decision.document_status——这个值已经由
            # jianti_domains.ingestion.service._reconcile_failure/_reconcile_success
            # （Task 8，已提交）按"有题 → REVIEWING，无题 → FAILED"（该阶段裁决 3）算好,
            # 仓储不重新推导一遍同一条业务规则（否则同一条判断分散在 Python 与 SQL 两处,
            # 后续改一处忘了改另一处是典型的技术债来源）。
            await session.execute(
                update(Document)
                .where(Document.id == self._document_id)
                .values(status=decision.document_status, error=decision.terminal_error, updated_at=moment)
            )

            job_values: dict[str, Any] = {
                "status": decision.job_status,
                "next_attempt_at": decision.next_attempt_at,
                "stream_phase": decision.stream_phase,
                "stream_message": decision.stream_message,
                "last_error": decision.terminal_error,
                "last_stream_event_at": moment,
                "lease_owner": None,
                "lease_expires_at": None,
                "updated_at": moment,
            }
            if decision.job_status in _JOB_TERMINAL_STATUSES:
                job_values["finished_at"] = moment
            await session.execute(
                update(DocumentJob).where(DocumentJob.document_id == self._document_id).values(**job_values)
            )

            # extraction_runs 驱动行（page_number=1）——如果这次失败发生在 run 被激活
            # 之前（比如凭据解密失败），这条 UPDATE 会影响 0 行,是预期行为,不是错误。
            await session.execute(
                update(ExtractionRun)
                .where(ExtractionRun.document_id == self._document_id, ExtractionRun.page_number == 1)
                .values(
                    status=decision.run_status,
                    error=decision.terminal_error,
                    error_code=decision.error_code,
                    finished_at=moment,
                    lease_owner=None,
                    lease_expires_at=None,
                )
            )

            if decision.reset_failure_streak:
                await reset_extraction_failure_streak(session, self._tenant_id, now=moment)

        # Task 13 review 修复轮 1，finding 1：把 TerminalDecision 的 job_status/
        # next_attempt_at/terminal_error 转发给 ProgressBus，否则 progress.py::_infer_kind()
        # 永远判不出 kind="job"/"done"——finalize() 是 reconcile_document() 唯一的终态写入点
        # （见模块顶部 docstring 与 docs/rebuild/08 §2），之前这里只传 phase/message，导致
        # 租户维度的队列总览频道对每一次终态转换（成功/失败/进 retry_wait）都保持沉默,
        # 即使 document_jobs 已经真的写到了新状态。kwarg 名字必须跟 _infer_kind() 实际读的
        # 名字逐字对齐：status/next_attempt_at/last_error（不是 error/errorMessage 这类
        # 近似名）。``TerminalDecision``（Task 7 的 DTO）没有 attempt 字段——不在这里发明
        # 一个假值,_infer_kind() 的 job 判定规则本身就允许单靠 status 一个字段命中。
        #
        # next_attempt_at/last_error 只在真的有值时才作为关键字传入,不是无条件传 None：
        # _infer_kind() 按"这个 key 有没有出现在 kwargs 里"而不是"值是不是 None"来判定
        # has_job_suffix（见该函数 docstring 与 test_progress_events.py::
        # test_terminal_status_without_job_suffix_fields_is_done）——无条件传
        # next_attempt_at=None/last_error=None 会让这两个 key 永远"出现",结果是真正干净
        # 成功的终态（没有重试、没有报错）也会被误判成 kind="job" 而不是 kind="done",
        # 丢失"这份文档已经彻底结束"这个更准确的信号。
        job_extra: dict[str, Any] = {"status": decision.job_status.value}
        if decision.next_attempt_at is not None:
            job_extra["next_attempt_at"] = decision.next_attempt_at
        if decision.terminal_error is not None:
            job_extra["last_error"] = decision.terminal_error

        await self._publish(phase=decision.stream_phase, message=decision.stream_message, **job_extra)

    async def renew_lease(self) -> bool:
        worker_id = self._require_lease_owner("renew_lease")
        async with session_scope() as session:
            return await lease.renew_lease(
                session,
                self._document_id,
                worker_id,
                now=now(),
                lease_seconds=settings.extraction_lease_seconds,
            )

    async def release_lease(self) -> None:
        worker_id = self._require_lease_owner("release_lease")
        async with session_scope() as session:
            await lease.release_lease(session, self._document_id, worker_id, now=now())


async def _insert_if_absent(session: AsyncSession, obj: object) -> bool:
    """尝试 INSERT ``obj``；命中唯一/主键冲突时把它当成"别人已经先插过了"，安全地

    no-op 并返回 ``False``,不是错误。fix round 1, finding 2：``get-or-create``
    （先 SELECT 判断存在与否,再决定要不要 INSERT）在两个并发事务都在同一时刻看见"不存在"
    时天然有竞态窗口——``FOR UPDATE`` 只能锁住一行已经存在的记录，锁不住"这一行根本还不
    存在"这件事本身。这里反过来：不先查,直接尝试 INSERT，让数据库的唯一约束本身充当
    原子的"检查并占坑"操作——两个并发事务谁先提交谁赢，另一个必然撞约束,不存在"两个都
    以为自己是第一个"的窗口。

    用 ``begin_nested()``（SAVEPOINT）包住这次尝试，而不是任由 ``IntegrityError`` 冒泡：
    PostgreSQL（以及 asyncpg）在一条语句失败之后会把整个外层事务标记为"已中止"，后续
    任何语句都会先炸一个 ``InFailedSqlTransactionError``——这个函数的调用方
    （``enqueue_document_extraction``）接受的是调用方传入的、请求作用域的 ``session``，
    不是自己开的独立事务，捕获异常本身不够,必须把这次失败的 INSERT 限制在一个可以单独
    回滚的 SAVEPOINT 里，让 session 剩下的部分（包括这次调用之前/之后的其它 INSERT
    尝试）保持可用。与 ``tests/integration/_helpers.py::assert_violates`` 已经在用的
    "SAVEPOINT + 捕获 IntegrityError + 回滚到 SAVEPOINT"是同一个模式（该文件的 docstring
    对这个必要性有更详细的说明）。已经用一段等价的最小复现脚本对着这批测试实际使用的
    ``sqlite+aiosqlite`` 引擎验证过：SAVEPOINT 失败回滚之后,同一个 session 里后续的
    INSERT/flush 仍然正常工作——不是只在真实 Postgres 上才成立。
    """
    nested = await session.begin_nested()
    session.add(obj)
    try:
        await session.flush()
    except IntegrityError:
        await nested.rollback()
        return False
    else:
        await nested.commit()
        return True


async def enqueue_document_extraction(
    session: AsyncSession,
    *,
    tenant_id: UUID,
    document_id: UUID,
    profile_id: UUID | None = None,
    priority: int = 0,
) -> None:
    """把一份原卷排进识题队列——写一行 ``document_jobs``（PK=``document_id``,
    ``status='queued'``），并为除第 1 页以外的每一页预建一行 ``extraction_runs``
    占位记录。docs/rebuild/08 stage 08 T15；fix round 1，finding 1 + 2。

    ## finding 1：必须为 page 2..N 预建 ``extraction_runs`` 占位行

    真实管道整卷只发一次多模态请求，``activate_run()`` 因此恒以
    ``page_number=1``/``idempotency_key=f"{document_id}:page:1:extract-v4"`` 被调用一次
    （见 ``jianti_domains.ingestion.service.assemble_extraction_request``）——这本身没错,
    错的是 ``finish_run()`` 把结果写回时用的是一条**不按 page_number 过滤**的
    ``UPDATE extraction_runs SET status='complete' ... WHERE document_id=:id``：这条语句
    的本意是"这个文档下所有 extraction_runs 行"一次性置 complete,但如果这个文档下
    自始至终只存在 page_number=1 这一行（旧代码的状态），它就只能碰到这一行。
    ``document_integrity`` 视图（``alembic/versions/0002_invariants.py``）的
    ``complete_pages`` 是 ``count(DISTINCT er.page_number) WHERE status='complete'``——
    多页文档因此永远 ``complete_pages < page_count``,``DocumentIntegrity.pages_ok``
    永久为 ``False``,``review_ready`` 永久为 ``False``,教师永远走不出审核待定态。

    修复：这里为每一页 **除了第 1 页** 预建一行 ``status='queued'``/``attempt=0``/
    ``lease_owner=NULL``/``lease_expires_at=NULL``/
    ``idempotency_key=f"{document_id}:page:{page_number}:extract-v4"`` 的占位行,
    ``provider``/``model`` 用 ``_PLACEHOLDER_PROVIDER``/``_PLACEHOLDER_MODEL``（这两列
    ``NOT NULL``，见 ``db/models/ingestion.py::ExtractionRun``,这些行永远不会被真正
    ``activate_run()`` 过，没有真实值可填）。这样 ``finish_run()`` 原有的、不按
    page_number 过滤的 ``UPDATE`` 会在同一次事务里把这些占位行和 page 1 的驱动行**一起**
    置为 ``complete``,``complete_pages`` 自然追上 ``page_count``。

    **page 1 的行依然完全不在这里插入**——这仍然是 ``activate_run()`` 独占的职责,原因
    没变：它的 ``ON CONFLICT (idempotency_key) DO UPDATE`` 的 ``set_`` 字典刻意不包含
    ``provider``/``model``/``model_profile_id``,前提正是"第一次真正激活"永远走它自己
    ``.values()`` 那条 INSERT 分支。这条边界本身是对的,之前 Task 15 报告据此得出的
    "所以干脆全部都不建"的结论才是过度推广——它只对 page 1 成立,对 page 2..N 不成立
    （page 2..N 的 idempotency_key 永远不会被 ``activate_run()`` 用同一个 key 再次
    INSERT/UPDATE,不存在"抢在真实激活之前占位、把真实值锁死"的风险）。

    ## finding 2：INSERT-then-catch 取代 get-or-create，且对每一行占位记录同样适用

    以前的实现先 ``session.get(DocumentJob, document_id, with_for_update=True)``
    检查存在与否,再决定要不要 INSERT——``FOR UPDATE`` 只能锁住已经存在的行,锁不住
    "两个并发事务都在这一行还不存在的那一刻读到‘不存在’"这个时刻本身,两个都会走到
    INSERT 分支,后提交的那个撞 PK 唯一约束,``IntegrityError`` 会未经捕获地冒泡成一次
    500,而不是教师期望的"和第一次点击效果一样"的 202。这里改成直接尝试 INSERT，用
    ``_insert_if_absent()``（见其 docstring）把冲突当成"已经有别的调用者插过了"—— 对
    ``document_jobs`` 那一行、以及下面每一行 page 2..N 的占位记录都是同一套处理:
    单个 INSERT 本身在数据库层面就是原子的检查-并-占坑操作,不存在"检查"和"插入"分离
    导致的竞态窗口。这个写法不依赖任何 Postgres 专属语法（不是
    ``postgresql.insert().on_conflict_do_nothing()``——那个编译不出 SQLite,这个函数会被
    ``tests/api`` 的内存 SQLite 会话直接调用),纯普通 INSERT + 捕获 ``IntegrityError``
    在两种方言下都成立。

    二次调用（教师手滑点了两次"开始识别"，或两次并发请求）的效果因此是彻底幂等的
    no-op：``document_jobs`` 那一行的 INSERT 会冲突、每一行占位记录的 INSERT 也会各自
    独立冲突（``idempotency_key`` 唯一索引），``_insert_if_absent()`` 把它们都吞掉,函数
    干净返回,不留下重复行,也不让异常冒泡成 500。

    调用方（``jianti_api/routers/documents.py::queue_document_extraction``）负责在调用前
    完成租户归属校验；这个函数信任传入的 ``tenant_id``/``document_id`` 组合已经安全，
    与 ``SqlExtractionRepository`` 同一条纪律（见该类模块 docstring）。
    """
    moment = now()
    await _insert_if_absent(
        session,
        DocumentJob(
            document_id=document_id,
            tenant_id=tenant_id,
            profile_id=profile_id,
            status=DocumentJobStatus.QUEUED,
            priority=priority,
            attempt=0,
            queued_at=moment,
            stream_phase="queued",
            updated_at=moment,
        ),
    )

    other_pages = (
        await session.execute(
            select(Page.id, Page.page_number).where(Page.document_id == document_id, Page.page_number != 1)
        )
    ).all()
    for page_id, page_number in other_pages:
        await _insert_if_absent(
            session,
            ExtractionRun(
                id=uuid4(),
                tenant_id=tenant_id,
                document_id=document_id,
                page_id=page_id,
                page_number=page_number,
                model_profile_id=None,
                provider=_PLACEHOLDER_PROVIDER,
                model=_PLACEHOLDER_MODEL,
                status=ExtractionRunStatus.QUEUED,
                attempt=0,
                idempotency_key=f"{document_id}:page:{page_number}:extract-v4",
                lease_owner=None,
                lease_expires_at=None,
                created_at=moment,
            ),
        )


__all__ = ["ProgressPublisher", "SqlExtractionRepository", "enqueue_document_extraction"]
