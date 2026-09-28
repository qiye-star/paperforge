"""``GradingRepositoryPort`` 的 SQL 实现：一次批改运行的取题、逐题落分、收尾
（docs/plan/13 R2/R7/R11/R20，Task 6c）。

``jianti_domains.teaching.grading.run_grading`` 是唯一调用方：
``load_items → (grade_one → persist_item)* → finalize``。
每个方法各开一个**短**事务（``session_factory()``，worker 里是 ``session_scope``）——模型调用可能要几十秒，
绝不能在它期间占着一个 idle-in-transaction 的连接（同 11 的 ``deps.scoped_model``）。

## 每次写入都先断言租约

``persist_item`` 与 ``finalize`` 的第一条语句都是 ``assert_grading_lease``（阻塞 ``FOR UPDATE``，行锁持有到
本事务提交）：租约早已过期、运行已被回收再被别人领走的僵尸 worker，写不进任何一题的分数，也收不了别人的尾。
加锁顺序照 ``grading_maintenance`` 模块 docstring 的约定：**运行 → 提交 → tenant_settings**。

## 取哪些题（R11 + R7 重试跳过）

交卷时（``submission_service.submit_submission``）客观题判分、空白题 0 分都已落成 ``submission_scores`` 行；
送自动给分的题**不建行**。所以「待自动给分」= 没有评分行、且有作答内容的题。已有行的一律跳过：

- 自动给分已出结果（``ai_score``/``ai_comment`` 非空）——重试不再为它花一次模型调用（R7）；
- 客观题判分 / 教师在批改期间先打了分（R3）——教师的分优先，模型不来覆盖。

没有作答内容的题（只有无标准答案的空白题会走到这里，其它空白题交卷时已 0 分）不送模型，等教师手工打分（R11）。

## 图片在这里重新校验

学生照片的 key 在上传票据有效期内可以被重写（同一个 ``submissions/{sid}/{qid}/{n}.{ext}`` 再 POST
一次），交卷时确认过的那张图不一定还是现在这张。所以读图时对每一张重新做一遍：key 语法与归属（必须是本提交、
本题的 submission key）→ ``stat`` 先查大小（``get_bytes(max_bytes=…)`` 是截断不是拒绝，靠它发现超限会把
半张图发给模型）→ 读字节 → Pillow 嗅探格式与尺寸。任何一步不过：**跳过这张图**、在该题的 ``result_json``
条目里记一笔（``skippedImages``），不让整次运行失败——一张坏图不该让同一份提交的其它题陪着重试到上限。题图同样处理。

学生照片**全部**没通过、又没有文字与点选的题，此刻已经是「无作答内容」（R11，终审 B 建议）：
不送模型（省一次调用，
也免得模型对着一道空题瞎给分），``finalize`` 时照交卷的空白题处理——有标准答案的写 ``score = 0``、
``graded_by = auto``、已确认；无标准答案的不建行、等教师手工打分。``result_json`` 该题条目记
``skipped = no_readable_content`` 与 ``skippedImages``。

## ``persist_item`` 的写法（R2）

``INSERT … ON CONFLICT DO UPDATE``，而不是先查后插：批改台（T7）可能在同一时刻为同一题插入教师评分行，
先查后插会撞主键。冲突时只有 ``graded_by = ai`` 的行才把 ``score`` 换成新的自动给分；其余（教师 / 客观题）
只补 ``ai_*`` 列，``score``/``graded_by``/``confirmed_at`` 原样不动——``ai_*`` 永不被教师覆盖，反过来
教师的分也永不被模型覆盖。
无标准答案的题 ``ai_score`` 为 NULL，``score`` 因此也是 NULL（教师必须手工打分，R9）。
"""

from __future__ import annotations

import base64
import time
from collections.abc import Callable, Sequence
from contextlib import AbstractAsyncContextManager
from datetime import datetime
from decimal import Decimal
from typing import Any, Final, cast
from uuid import UUID

from sqlalchemy import Table, case, null, select, update
from sqlalchemy.dialects.postgresql import insert as pg_insert
from sqlalchemy.ext.asyncio import AsyncSession

from jianti_adapters.db.models.teaching import (
    Assignment,
    AssignmentItem,
    GradingRun,
    Submission,
    SubmissionAnswer,
    SubmissionScore,
)
from jianti_adapters.queue.grading_lease import assert_grading_lease
from jianti_adapters.queue.grading_maintenance import reset_grading_failure_streak
from jianti_adapters.storage.images import inspect_image_header
from jianti_adapters.teaching.answers_repository import image_keys_of, load_answers
from jianti_adapters.teaching.assignments_repository import load_items as load_assignment_items
from jianti_adapters.teaching.submission_service import recompute_submission
from jianti_core.errors import InvalidStorageKeyError, JiantiError, NotFoundError
from jianti_core.time import now
from jianti_domains.enums import (
    AnswerStatus,
    AssetRole,
    ExtractionRunStatus,
    GradedBy,
    QuestionType,
    SubmissionStatus,
)
from jianti_domains.model_calls import ModelImage
from jianti_domains.ports import StoragePort
from jianti_domains.storage_keys import LIMITS, DocumentKey, Purpose, SubmissionKey, bucket_for, parse_key
from jianti_domains.teaching.grading import GradeOutcome
from jianti_domains.teaching.grading_prompts import MAX_QUESTION_IMAGES, GradeItem
from jianti_domains.teaching.scoring import MAX_IMAGES_PER_ANSWER

SessionFactory = Callable[[], AbstractAsyncContextManager[AsyncSession]]

#: 单张图的读取上限：学生照片是 ``LIMITS[SUBMISSION]``（10 MB，上传票据同一个数）；题图是识题裁出来的 crop，
#: 远小于它，用同一个上限兜底即可。
_MAX_IMAGE_BYTES: Final = LIMITS[Purpose.SUBMISSION].max_bytes
#: Pillow 嗅探只需要文件头（同 ``storage.validation`` 的 64 KiB 约定）。
_HEADER_BYTES: Final = 64 * 1024
#: 照片全部读图失败、没有文字与点选的题在 ``result_json`` 里的跳过原因。
UNREADABLE_SKIP_REASON: Final = "no_readable_content"
#: 送给模型的题图角色：题干图与选项图；答案图不送（它就是标准答案的一部分，已经以文字进了题目数据）。
_QUESTION_IMAGE_ROLES: Final = frozenset({AssetRole.QUESTION.value, AssetRole.OPTION.value})


class _SkippedImageError(Exception):
    """一张图没通过读图校验。只在本模块内部流转，``reason`` 进 ``result_json``。"""

    def __init__(self, reason: str) -> None:
        super().__init__(reason)
        self.reason = reason


class SqlGradingRepository:
    """一次批改运行（一个 ``run_id``、一个持有租约的 ``worker_id``）的仓储。实例只服务一次执行。

    ``load_items`` 的结果缓存在实例上：worker 要先看「本批有没有图」来选模型（``requires_vision``），
    ``run_grading`` 随后再调一次——图片只读一次，两次看到的是同一批题。
    """

    def __init__(
        self, session_factory: SessionFactory, storage: StoragePort, *, run_id: UUID, worker_id: str
    ) -> None:
        self._session_factory = session_factory
        self._storage = storage
        self._run_id = run_id
        self._worker_id = worker_id
        self._items: tuple[GradeItem, ...] | None = None
        #: 照片全部读图失败、又没有文字与点选的题（模块 docstring）：不送模型，``finalize`` 时按空白题落分。
        self._unreadable: tuple[GradeItem, ...] = ()
        self._image_notes: dict[UUID, list[dict[str, Any]]] = {}
        self._tenant_id: UUID | None = None
        self._submission_id: UUID | None = None
        self._assigned_by: UUID | None = None
        self._mark = time.monotonic()

    @property
    def assigned_by(self) -> UUID | None:
        """布置这份作业的教师（``assignments.created_by``，可空）——worker 用它作计量的 ``user_id``。
        ``load_items`` 之后才有值。"""
        return self._assigned_by

    @staticmethod
    def _require(value: UUID | None) -> UUID:
        """``load_items`` 装好的上下文；``run_grading`` 恒先调 ``load_items``，缺了是调用方契约被破坏。"""
        if value is None:  # pragma: no cover - 调用方契约
            raise RuntimeError("SqlGradingRepository.load_items 必须先于写入调用")
        return value

    def _check_run(self, run_id: UUID) -> None:
        if run_id != self._run_id:  # pragma: no cover - 调用方契约
            raise ValueError("SqlGradingRepository 只服务构造时给定的那一条运行")

    # ── load_items ───────────────────────────────────────────────

    async def load_items(self, run_id: UUID) -> Sequence[GradeItem]:
        self._check_run(run_id)
        if self._items is not None:
            return self._items

        async with self._session_factory() as session:
            run = await session.get(GradingRun, run_id)
            if run is None:
                raise NotFoundError()
            submission = (
                await session.execute(select(Submission).where(Submission.id == run.submission_id))
            ).scalar_one()
            assignment = (
                await session.execute(select(Assignment).where(Assignment.id == submission.assignment_id))
            ).scalar_one()
            items = await load_assignment_items(
                session, tenant_id=submission.tenant_id, assignment_id=submission.assignment_id
            )
            answers = await load_answers(session, submission_id=submission.id)
            scored_rows = await session.execute(
                select(SubmissionScore.question_id).where(SubmissionScore.submission_id == submission.id)
            )
            scored = set(scored_rows.scalars())
        self._tenant_id = submission.tenant_id
        self._submission_id = submission.id
        self._assigned_by = assignment.created_by

        grade_items: list[GradeItem] = []
        unreadable: list[GradeItem] = []
        for item in items:
            answer = answers.get(item.question_id)
            if item.question_id in scored or not _has_content(answer):
                continue
            grade_item = await self._grade_item(item, answer)
            if _nothing_readable(grade_item):
                unreadable.append(grade_item)
                continue
            grade_items.append(grade_item)
        self._items = tuple(grade_items)
        self._unreadable = tuple(unreadable)
        self._mark = time.monotonic()
        return self._items

    async def _grade_item(self, item: AssignmentItem, answer: SubmissionAnswer | None) -> GradeItem:
        snapshot: dict[str, Any] = item.snapshot
        notes: list[dict[str, Any]] = []
        student_images: list[ModelImage] = []
        for index, key in enumerate(image_keys_of(answer)[:MAX_IMAGES_PER_ANSWER], start=1):
            try:
                student_images.append(await self._read_student_image(key, question_id=item.question_id))
            except _SkippedImageError as skipped:
                notes.append({"kind": "student", "index": index, "reason": skipped.reason})
        question_images: list[ModelImage] = []
        refs = [
            asset
            for asset in snapshot.get("assets") or []
            if isinstance(asset, dict) and asset.get("role") in _QUESTION_IMAGE_ROLES
        ]
        for index, asset in enumerate(refs[:MAX_QUESTION_IMAGES], start=1):
            try:
                question_images.append(await self._read_question_image(asset.get("key")))
            except _SkippedImageError as skipped:
                notes.append({"kind": "question", "index": index, "reason": skipped.reason})
        if notes:
            self._image_notes[item.question_id] = notes

        has_standard_answer = snapshot.get("answerStatus") == AnswerStatus.PRESENT.value
        return GradeItem(
            question_id=item.question_id,
            question_type=QuestionType(snapshot["type"]),
            stem=str(snapshot.get("stem") or ""),
            options=tuple(
                (str(option.get("key", "")), str(option.get("content", "")))
                for option in snapshot.get("options") or []
                if isinstance(option, dict)
            ),
            standard_answer=snapshot.get("answer") if has_standard_answer else None,
            analysis=snapshot.get("analysis") if has_standard_answer else None,
            # 按 answer_status 判，不看答案文本是否为空（``GradeItem`` docstring）。
            has_standard_answer=has_standard_answer,
            max_score=Decimal(item.max_score),
            student_choice_keys=tuple(answer.choice_keys or ()) if answer is not None else (),
            student_text=(answer.answer_text or "") if answer is not None else "",
            student_images=tuple(student_images),
            question_images=tuple(question_images),
        )

    async def _read_student_image(self, key: str, *, question_id: UUID) -> ModelImage:
        try:
            parsed = parse_key(key)
        except InvalidStorageKeyError:
            raise _SkippedImageError("invalid_key") from None
        # 只认本提交、本题的照片：作答行里的 key 是学生侧写入的，归属再核一遍。
        if (
            not isinstance(parsed, SubmissionKey)
            or parsed.submission_id != self._submission_id
            or parsed.question_id != question_id
        ):
            raise _SkippedImageError("foreign_key")
        return await self._read_image(key, parsed)

    async def _read_question_image(self, key: object) -> ModelImage:
        if not isinstance(key, str) or not key:
            raise _SkippedImageError("missing_key")
        try:
            parsed = parse_key(key)
        except InvalidStorageKeyError:
            raise _SkippedImageError("invalid_key") from None
        if not isinstance(parsed, DocumentKey):
            raise _SkippedImageError("foreign_key")
        return await self._read_image(key, parsed)

    async def _read_image(self, key: str, parsed: DocumentKey | SubmissionKey) -> ModelImage:
        bucket = bucket_for(parsed, tenant_id=self._require(self._tenant_id))
        stat = await self._storage.stat(key, bucket=bucket)
        if stat is None:
            raise _SkippedImageError("missing")
        if stat.size > _MAX_IMAGE_BYTES:
            raise _SkippedImageError("too_large")
        data = await self._storage.get_bytes(key, bucket=bucket, max_bytes=_MAX_IMAGE_BYTES)
        try:
            facts = inspect_image_header(data[:_HEADER_BYTES])
        except JiantiError as exc:  # ImageUndecodableError / ImageTooLargeError
            raise _SkippedImageError(exc.code) from None
        # label 由 grading_prompts.grading_images 统一换成 R10 的措辞，这里只占位。
        return ModelImage(
            label="", media_type=facts.content_type, data_base64=base64.b64encode(data).decode("ascii")
        )

    # ── persist_item ─────────────────────────────────────────────

    async def persist_item(self, run_id: UUID, item: GradeItem, outcome: GradeOutcome) -> None:
        self._check_run(run_id)
        tenant_id, submission_id = self._require(self._tenant_id), self._require(self._submission_id)
        elapsed_ms = int((time.monotonic() - self._mark) * 1000)
        parsed = outcome.parsed
        moment = now()
        key_points = [{"point": point.point, "earned": point.earned} for point in parsed.key_points]

        async with self._session_factory() as session:
            await assert_grading_lease(session, run_id=run_id, worker_id=self._worker_id, now=moment)

            table = cast("Table", SubmissionScore.__table__)
            statement = pg_insert(table).values(
                tenant_id=tenant_id,
                submission_id=submission_id,
                question_id=item.question_id,
                score=parsed.score,
                graded_by=GradedBy.AI.value,
                ai_score=parsed.score,
                ai_comment=parsed.comment,
                ai_key_points=key_points,
                ai_confidence=parsed.confidence,
                confirmed_at=None,
                comment="",
                updated_at=moment,
            )
            excluded = statement.excluded
            is_ai = table.c.graded_by == GradedBy.AI.value
            statement = statement.on_conflict_do_update(
                index_elements=[table.c.submission_id, table.c.question_id],
                set_={
                    "ai_score": excluded.ai_score,
                    "ai_comment": excluded.ai_comment,
                    "ai_key_points": excluded.ai_key_points,
                    "ai_confidence": excluded.ai_confidence,
                    # 只有仍归模型的行才跟着换分；教师 / 客观题的分原样不动（模块 docstring）。
                    "score": case((is_ai, excluded.score), else_=table.c.score),
                    "confirmed_at": case((is_ai, null()), else_=table.c.confirmed_at),
                    "updated_at": excluded.updated_at,
                },
            )
            await session.execute(statement)

            run = (await session.execute(select(GradingRun).where(GradingRun.id == run_id))).scalar_one()
            summary: dict[str, Any] = dict(run.result_json or {})
            entries: dict[str, Any] = dict(summary.get("items") or {})
            entry: dict[str, Any] = {"raw": outcome.raw_text, "elapsedMs": elapsed_ms, "model": outcome.model}
            notes = self._image_notes.get(item.question_id)
            if notes:
                entry["skippedImages"] = notes
            entries[str(item.question_id)] = entry
            summary["items"] = entries
            run.result_json = summary
            run.provider = outcome.provider
            run.model = outcome.model
            run.updated_at = moment
            await session.flush()
        self._mark = time.monotonic()

    # ── finalize ─────────────────────────────────────────────────

    async def finalize(self, run_id: UUID) -> None:
        """运行 complete → 提交 ai_grading → ai_graded → 重算总分与复核态（R3）→ 清零批改熔断计数。

        一个事务。
        """
        self._check_run(run_id)
        moment = now()
        async with self._session_factory() as session:
            await assert_grading_lease(session, run_id=run_id, worker_id=self._worker_id, now=moment)
            run = (await session.execute(select(GradingRun).where(GradingRun.id == run_id))).scalar_one()
            run.status = ExtractionRunStatus.COMPLETE
            run.lease_owner = None
            run.lease_expires_at = None
            run.next_attempt_at = None
            run.error = None
            run.error_code = None
            run.finished_at = moment
            run.updated_at = moment
            await session.flush()

            await self._persist_unreadable(session, run, moment)

            await session.execute(
                update(Submission)
                .where(Submission.id == run.submission_id, Submission.status == SubmissionStatus.AI_GRADING)
                .values(status=SubmissionStatus.AI_GRADED, updated_at=moment)
                .execution_options(synchronize_session=False)
            )
            await recompute_submission(session, submission_id=run.submission_id, now=moment)
            await reset_grading_failure_streak(session, tenant_id=run.tenant_id, now=moment)

    async def _persist_unreadable(self, session: AsyncSession, run: GradingRun, moment: datetime) -> None:
        """照片全部读图失败、没有文字与点选的题按 R11 空白题落分（见模块 docstring）。已有评分行（教师在批改
        期间先打了分）的 ``ON CONFLICT DO NOTHING``——教师的分优先。调用方已断言租约、锁住运行行。
        """
        if not self._unreadable:
            return
        tenant_id, submission_id = self._require(self._tenant_id), self._require(self._submission_id)
        table = cast("Table", SubmissionScore.__table__)
        summary: dict[str, Any] = dict(run.result_json or {})
        entries: dict[str, Any] = dict(summary.get("items") or {})
        for item in self._unreadable:
            if item.has_standard_answer:
                await session.execute(
                    pg_insert(table)
                    .values(
                        tenant_id=tenant_id,
                        submission_id=submission_id,
                        question_id=item.question_id,
                        score=Decimal(0),
                        graded_by=GradedBy.AUTO.value,
                        confirmed_at=moment,
                        comment="",
                        updated_at=moment,
                    )
                    .on_conflict_do_nothing(index_elements=[table.c.submission_id, table.c.question_id])
                )
            entry: dict[str, Any] = {"skipped": UNREADABLE_SKIP_REASON}
            notes = self._image_notes.get(item.question_id)
            if notes:
                entry["skippedImages"] = notes
            entries[str(item.question_id)] = entry
        summary["items"] = entries
        run.result_json = summary
        await session.flush()


def _nothing_readable(item: GradeItem) -> bool:
    """交卷时有作答内容（只有照片），但照片一张都没通过读图校验：此刻等于空白（R11）。"""
    return not item.student_choice_keys and not item.student_text and not item.student_images


def _has_content(answer: SubmissionAnswer | None) -> bool:
    """与 ``submission_service._has_content`` 同一判定：点选、文字、照片任一非空。"""
    if answer is None:
        return False
    return bool(answer.choice_keys) or bool(answer.answer_text) or bool(image_keys_of(answer))


__all__ = ["UNREADABLE_SKIP_REASON", "SessionFactory", "SqlGradingRepository"]
