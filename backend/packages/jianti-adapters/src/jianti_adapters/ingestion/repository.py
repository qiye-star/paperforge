"""``ExtractionRepositoryPort`` 的真实（PostgreSQL）实现。docs/rebuild/08 stage 08 T12。

``SqlExtractionRepository`` 在构造时绑定 ``tenant_id``/``document_id``/``lease_owner``
（`jianti_domains.ingestion.ports` 模块 docstring「一个方法＝一个事务，且领域层永远拿不到
``Session``」一节的具体落地）——**14 个方法没有一个接受 ``Session`` 参数**，每个方法自己
``async with session_scope() as session: ...``，正常退出即提交，异常退出即回滚
（``jianti_adapters.db.session.session_scope`` 的语义）。写方法在事务内的第一条语句是
``lease.assert_lease(...)``（``lease_owner is None`` 时跳过——对应旧实现
``if (workerId) { assertLease(...) }`` 的同一条分支）；`claim`/`renew_lease`/`release_lease`
三个方法本身就是"围绕这一把租约做操作"，``lease_owner`` 在这三个方法里不是可选参数
（见各自的实现说明），不适用"跳过断言"这条规则。

进度发布（SSE/Redis）在 Task 13 才有真正的基础设施；这里先定义一个最小 ``Protocol`` 占位
（``ProgressPublisher``），``progress=None`` 时每个"提交之后本该发一次事件"的地方都是
纯粹的 no-op，不是错误——**只在事务提交成功之后才调用**，租约丢失导致的回滚路径永远不会
走到发布这一步（这也是 Port docstring「没有 ``ProgressPort``」一节强调的结构性保证）。
"""

from __future__ import annotations

from collections.abc import Mapping, Sequence
from datetime import timedelta
from typing import Any, Protocol
from uuid import UUID, uuid4

from sqlalchemy import ColumnElement, delete, select, text, true, tuple_, update
from sqlalchemy.dialects.postgresql import insert as pg_insert
from sqlalchemy.ext.asyncio import AsyncSession

from jianti_adapters.db.models.bank import (
    Question,
    QuestionAsset,
    QuestionExtractionVariant,
    QuestionTag,
    Tag,
)
from jianti_adapters.db.models.billing import TenantSettings
from jianti_adapters.db.models.ingestion import Document, DocumentJob, DocumentSection, ExtractionRun, Page
from jianti_adapters.db.session import session_scope
from jianti_adapters.queue import lease
from jianti_adapters.queue.circuit import reset_extraction_failure_streak
from jianti_core.config import settings
from jianti_core.time import now
from jianti_domains.enums import (
    DocumentJobStatus,
    ExtractionRunStatus,
    ExtractionVariantSource,
    QuestionStatus,
)
from jianti_domains.ingestion.integrity import DocumentIntegrity, SectionIntegrity
from jianti_domains.ingestion.ports import (
    ActiveRun,
    ClaimOutcome,
    CompletedRun,
    ExtractionContext,
    PersistedQuestion,
    QuestionDraft,
    SectionRow,
    SourcePage,
    TerminalDecision,
)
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
        """``claim``/``renew_lease``/``release_lease`` 三个方法本身就是在操作某一把具名

        租约——``lease_owner=None``（"这次调用没有 worker 持有租约"）对这三个方法没有
        意义，T10 的 ``lease.claim_job``/``renew_lease``/``release_lease`` 签名本身也要求
        ``worker_id: str``（不是 ``str | None``）。构造时没绑定真实 worker id 却调用这三个
        方法是调用方的编程错误，这里大声拒绝而不是静默传一个哨兵字符串下去。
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
            tag_rows = (
                await session.execute(
                    text("SELECT DISTINCT name FROM tag_catalog WHERE tenant_id = :tenant_id"),
                    {"tenant_id": str(self._tenant_id)},
                )
            ).scalars().all()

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
        return DocumentIntegrity(
            document_id=self._document_id,
            tenant_id=doc_row["tenant_id"],
            page_count=doc_row["page_count"],
            stored_page_numbers=tuple(doc_row["page_numbers"] or ()),
            complete_page_numbers=tuple(complete_page_numbers),
            sections=sections,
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
        async with session_scope() as session:
            if self._lease_owner is not None:
                await lease.assert_lease(session, self._document_id, self._lease_owner, now=now())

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
                    lease_owner=self._lease_owner,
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
                        "lease_owner": self._lease_owner,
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

    async def write_stream_meta(self, *, question_total: int, meta: ParsedDocumentMeta) -> None:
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
                            "bbox": bbox_payload,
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
                await session.execute(delete(QuestionAsset).where(QuestionAsset.question_id == question_id))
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

                variant_payload = dict(draft.variant_payload)
                variant_stmt = (
                    pg_insert(QuestionExtractionVariant)
                    .values(
                        id=uuid4(),
                        tenant_id=self._tenant_id,
                        question_id=question_id,
                        source=ExtractionVariantSource.VISION,
                        payload=variant_payload,
                        agreement=draft.agreement,
                        created_at=moment,
                        updated_at=moment,
                    )
                    .on_conflict_do_update(
                        index_elements=[
                            QuestionExtractionVariant.question_id,
                            QuestionExtractionVariant.source,
                        ],
                        set_={
                            "payload": variant_payload,
                            "agreement": draft.agreement,
                            "updated_at": moment,
                        },
                    )
                )
                await session.execute(variant_stmt)

            # 无论是否命中 approved 跳过分支，进度（已识别到第几题）都要往前走——否则
            # 一份"全是 approved 题目"的重跑会让题号计数永远卡在 0，被误判成"缺失"。
            progress_moment = now()
            await session.execute(
                update(DocumentJob)
                .where(DocumentJob.document_id == self._document_id)
                .values(
                    completed_question_numbers=[dict(marker) for marker in completed],
                    stream_phase="receiving",
                    last_stream_event_at=progress_moment,
                    updated_at=progress_moment,
                )
            )

        await self._publish(phase="receiving", message=f"已识别 {len(completed)} 题")
        return PersistedQuestion(question_id=question_id, skipped_because_approved=skipped)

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


async def enqueue_document_extraction(
    session: AsyncSession,
    *,
    tenant_id: UUID,
    document_id: UUID,
    profile_id: UUID | None = None,
    priority: int = 0,
) -> None:
    """把一份原卷排进识题队列——写一行 ``document_jobs``（PK=``document_id``,
    ``status='queued'``）。docs/rebuild/08 stage 08 T15。

    重复排队（教师手滑点了两次"开始识别"）必须是幂等的——不能覆盖一个可能已经在
    ``processing``/``retry_wait`` 的任务，第二次调用是全然的 no-op（``document_jobs`` 的
    PK 本身就是 ``document_id``，见 ``db/models/ingestion.py::DocumentJob``）。用
    ``session.get(DocumentJob, document_id, with_for_update=True)`` 取行锁后 get-or-create，
    不用 ``pg_insert(...).on_conflict_do_nothing()``——两个理由：① 照抄
    ``jianti_api/routers/models.py::_ensure_tenant_settings``/
    ``jianti_adapters.queue.circuit.pause_tenant`` 已经在用的同一个"PK 已知、单行、
    get-or-create"惯例，不为这一个函数另起一种写法；② ``postgresql.insert()`` 的
    ``on_conflict_do_nothing`` 是 PostgreSQL 方言专属语法，编译不出 SQLite——这个函数
    直接接受调用方传入的 ``session``（不像本文件其余方法各自开 ``session_scope()`` 连生产
    Postgres），会被 ``tests/api`` 的内存 SQLite 会话直接调用，必须保持跨方言可编译。
    真实并发下"同一租户同时双击两次"的竞态窗口极窄（且是 UI 层面的误操作，不是常态并发
    场景）；即使命中，第二次 INSERT 撞 PK 唯一约束会抛 ``IntegrityError``，比静默覆盖一个
    正在处理中的任务更安全——调用方目前没有捕获它，行为上等价于把这种理论上的竞态
    降级成一次可诊断的 500 而不是数据错乱，比在 SQLite 上完全不可用更值得接受。

    调用方（``jianti_api/routers/documents.py::queue_document_extraction``）负责在调用前
    完成租户归属校验；这个函数信任传入的 ``tenant_id``/``document_id`` 组合已经安全，
    与 ``SqlExtractionRepository`` 同一条纪律（见该类模块 docstring）。

    ## 刻意偏离 brief 字面描述的一点：不预建 ``extraction_runs`` 行

    T15 分派记录的字面描述是"每页一行 extraction_runs（status='queued', attempt=0,
    idempotency_key=f"{document_id}:page:{page_number}:extract-v4"）"，这里没有照做，
    理由是它与已经提交并测试过的 Task 8/12/14 代码存在真实冲突，不是漏做：

    1. 真实管道是"整卷一次多模态请求"，不是"逐页一次请求"——``jianti_domains.ingestion.
       service.extraction_idempotency_key(document_id)`` 恒定返回
       ``f"{document_id}:page:1:extract-v4"``（该函数 docstring 原话："新管道虽然整卷
       只发一次请求，但沿用同一个键模板"）。一份文档全程只有**一行** ``extraction_runs``，
       不是每页一行——按页码循环预建 N 行会在多页文档上产生 N-1 行永远不会被任何代码路径
       更新的孤儿行。
    2. 即使只预建 page_number=1 那一行，也会破坏 ``SqlExtractionRepository.activate_run()``
       的 upsert 假设：它的 ``ON CONFLICT (idempotency_key) DO UPDATE`` 的 ``set_`` 字典
       刻意不包含 ``provider``/``model``/``model_profile_id``（只更新
       ``status``/``attempt``/``raw_json``/``error``/``lease_owner``/``lease_expires_at``/
       ``finished_at``）——这个设计的前提是"第一次真正激活"永远走 INSERT 分支（由
       ``activate_run`` 自己的 ``.values()`` 首次写入这三列的真实值），ON CONFLICT 分支只
       处理"同一次任务的重试"。如果这里提前用占位 ``provider=""``/``model=""`` 插入了同一个
       idempotency_key 的行，worker 第一次真正调用 ``activate_run()`` 时就会落进 ON
       CONFLICT 分支而不是 INSERT 分支，导致这一行的 ``provider``/``model``/
       ``model_profile_id`` 永久卡在占位值——这两列在 ``extraction_runs`` 表定义里是
       ``NOT NULL``（``db/models/ingestion.py::ExtractionRun``），且没有任何后续代码路径
       会修正它们。
    3. 派发/领取/回收全部只读写 ``document_jobs``（``jianti_adapters.queue.lease.
       claim_job``/``jianti_worker.tasks.dispatch.dispatch_tick``），``extraction_runs``
       从不参与这条路径；``load_snapshot()``（进度快照的唯一数据源，见
       ``jianti_adapters.queue.progress``）也只读 ``document_jobs``/``documents``/
       ``tenant_settings``，不读 ``extraction_runs``。所以本函数不预建 ``extraction_runs``
       行不会让任何下游（HTTP 路由、SSE、轮询、worker）功能缺失——那一行由
       ``assemble_extraction_request()`` 在 worker 真正开始处理时自己创建，带着真实的
       provider/model/profile_id。

    这条偏离已在 Task 15 报告的 concerns 一节记录。
    """
    existing = await session.get(DocumentJob, document_id, with_for_update=True)
    if existing is not None:
        return

    moment = now()
    session.add(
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
        )
    )
    await session.flush()


__all__ = ["ProgressPublisher", "SqlExtractionRepository", "enqueue_document_extraction"]
