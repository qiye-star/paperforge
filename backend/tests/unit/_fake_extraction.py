"""内存假实现，供 T8（三个服务函数）及本任务自己的单测使用。

``FakeExtractionRepository`` 记录每次调用到 ``self.calls``（``list[tuple[str, dict[str,
Any]]]``：方法名 + 关键字参数），支持通过构造参数注入：预置的 ``ExtractionContext``、一个
可选的 ``CompletedRun``（模拟幂等 replay）、一份 ``DocumentIntegrity``、以及一组
"调用这些方法名时抛 ``LeaseLostError``" 的方法名集合（``raise_lease_lost_on``，公开可变属性，
测试可以在构造之后随时增删，模拟"这次调用之前租约还在，这次调用时刚好丢了"）。

``FakeCropper`` 返回固定的 ``CropResult``，同样记录调用。

两者都是真正实现 Protocol 形状的类（不是意外 duck-typing 出来的），静态赋值检查见
``tests/unit/test_ingestion_port_conformance.py``。
"""

from __future__ import annotations

from collections.abc import Mapping, Sequence
from typing import Any
from uuid import UUID, uuid4

from jianti_core.errors import LeaseLostError
from jianti_domains.enums import ContentKind
from jianti_domains.ingestion.integrity import DocumentIntegrity
from jianti_domains.ingestion.ports import (
    ActiveRun,
    ClaimOutcome,
    CompletedRun,
    CropResult,
    ExtractionContext,
    LooseImageDraft,
    MaterialDraft,
    PercentBox,
    PersistedQuestion,
    QuestionDraft,
    TerminalDecision,
)
from jianti_domains.ingestion.schema import ParsedDocumentMeta, ParsedSection

#: ``self.calls`` 里一条记录：方法名 + 该次调用的关键字参数快照。
CallRecord = tuple[str, dict[str, Any]]


class FakeExtractionRepository:
    """``ExtractionRepositoryPort`` 的内存假实现。

    只读方法（``load_context``/``find_completed_run``/``load_integrity``/
    ``load_stored_diagnostics``/``has_approved_questions``）永远不抛 ``LeaseLostError``——
    真实仓储里只有写方法的第一条语句是租约断言，这里照抄同一条结构性规则（模块
    ``jianti_domains.ingestion.ports`` docstring 的「一个方法＝一个事务」一节）。
    """

    def __init__(
        self,
        *,
        context: ExtractionContext | None = None,
        completed_run: CompletedRun | None = None,
        integrity: DocumentIntegrity | None = None,
        stored_diagnostics: Mapping[str, Any] | None = None,
        claim_outcome: ClaimOutcome | None = None,
        raise_lease_lost_on: set[str] | None = None,
        finish_run_dropped_keys: Sequence[str] = (),
        has_approved_questions: bool = False,
    ) -> None:
        self._context = context
        self._completed_run = completed_run
        self._integrity = integrity
        self._stored_diagnostics = stored_diagnostics
        self._claim_outcome = claim_outcome or ClaimOutcome(claimed=True, attempt=1, reason="claimed")

        #: `has_approved_questions()` 的返回值——"这份文档在**上一次**跑成功时留下过
        #: 已批准的题目"。默认 `False`（全新文档），演练裁决 3 的保护路径时置为 `True`。
        #: 公开可变，测试也可以在构造之后直接赋值。
        self.has_approved_questions_result = has_approved_questions

        #: `finish_run()` 返回的、`keep` 之外被判定为孤儿的 crop key 列表——默认空
        #: 元组（跟 Task 7 的原始假实现行为一致，不破坏任何已有测试）。测试可以在构造时
        #: 传入，也可以构造之后直接赋值 `repo.finish_run_dropped_keys = (...)`，用来演练
        #: `_reconcile_success` 清理孤儿裁剪对象、以及该清理调用失败时的兜底路径。
        self.finish_run_dropped_keys: Sequence[str] = tuple(finish_run_dropped_keys)

        #: 公开、可变——测试可以在构造之后随时 ``.add(...)``/``.discard(...)`` 来模拟
        #: "某次写调用时租约刚好丢了"。只要方法名留在这个集合里，该方法的每一次调用都会抛
        #: ``LeaseLostError``（不是只抛一次）；测试需要"只丢一次"时自己在断言后 discard。
        self.raise_lease_lost_on: set[str] = set(raise_lease_lost_on or ())

        #: 每次方法调用（含只读方法）都会在这里追加一条记录，供测试断言"某方法被调用了/
        #: 没被调用/带着某些参数被调用"。
        self.calls: list[CallRecord] = []

        #: ``ensure_sections`` 的幂等状态：同一个 label 第二次传入时复用同一个 section_id，
        #: 模拟真实仓储里 "UNIQUE(document_id, label)" 的幂等写入。
        self._section_ids: dict[str, UUID] = {}

        #: 供测试事后检查都持久化过哪些题目/终态决定。
        self.persisted_questions: list[QuestionDraft] = []
        #: 10d §三：每次 ``replace_materials`` 调用传进来的整批草稿。
        self.replaced_materials: list[tuple[MaterialDraft, ...]] = []
        #: 10e §2.2：每次 ``replace_loose_images`` 调用传进来的整批草稿。
        self.replaced_loose_images: list[tuple[LooseImageDraft, ...]] = []
        self.finalized: TerminalDecision | None = None
        self.lease_released = False
        self.renew_count = 0

    def _note(self, name: str, **kwargs: Any) -> None:
        self.calls.append((name, kwargs))

    def _note_write(self, name: str, **kwargs: Any) -> None:
        """写方法的记录点：先记录调用发生过，再检查是否该模拟租约丢失。"""
        self._note(name, **kwargs)
        if name in self.raise_lease_lost_on:
            raise LeaseLostError()

    # ── 只读 ──

    async def load_context(self) -> ExtractionContext:
        self._note("load_context")
        if self._context is None:
            raise RuntimeError(
                "FakeExtractionRepository: 没有配置 context，构造时传入 context=... 才能调用 load_context()"
            )
        return self._context

    async def find_completed_run(self, idempotency_key: str) -> CompletedRun | None:
        self._note("find_completed_run", idempotency_key=idempotency_key)
        return self._completed_run

    async def load_integrity(self) -> DocumentIntegrity:
        self._note("load_integrity")
        if self._integrity is None:
            raise RuntimeError(
                "FakeExtractionRepository: 没有配置 integrity，"
                "构造时传入 integrity=... 才能调用 load_integrity()"
            )
        return self._integrity

    async def load_stored_diagnostics(self) -> Mapping[str, Any] | None:
        self._note("load_stored_diagnostics")
        return self._stored_diagnostics

    async def has_approved_questions(self) -> bool:
        self._note("has_approved_questions")
        return self.has_approved_questions_result

    # ── 写：各自独立事务，进 self.calls 前先检查 raise_lease_lost_on ──

    async def claim(self) -> ClaimOutcome:
        self._note_write("claim")
        return self._claim_outcome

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
        self._note_write(
            "activate_run",
            idempotency_key=idempotency_key,
            page_id=page_id,
            page_number=page_number,
            profile_id=profile_id,
            provider=provider,
            model=model,
        )
        return ActiveRun(run_id=uuid4(), attempt=1)

    async def ensure_sections(self, sections: Sequence[ParsedSection]) -> Mapping[str, UUID]:
        self._note_write("ensure_sections", sections=tuple(sections))
        result: dict[str, UUID] = {}
        for section in sections:
            section_id = self._section_ids.setdefault(section.label, uuid4())
            result[section.label] = section_id
        return result

    async def write_stream_meta(
        self, *, question_total: int, meta: ParsedDocumentMeta, content_kind: ContentKind | None
    ) -> None:
        self._note_write(
            "write_stream_meta", question_total=question_total, meta=meta, content_kind=content_kind
        )

    async def write_progress(self, *, phase: str, message: str) -> None:
        self._note_write("write_progress", phase=phase, message=message)

    async def replace_materials(self, materials: Sequence[MaterialDraft]) -> None:
        self._note_write("replace_materials", materials=tuple(materials))
        self.replaced_materials.append(tuple(materials))

    async def replace_loose_images(self, images: Sequence[LooseImageDraft]) -> None:
        self._note_write("replace_loose_images", images=tuple(images))
        self.replaced_loose_images.append(tuple(images))

    async def persist_question(
        self,
        draft: QuestionDraft,
        *,
        completed: Sequence[Mapping[str, str]],
    ) -> PersistedQuestion:
        self._note_write("persist_question", draft=draft, completed=tuple(completed))
        self.persisted_questions.append(draft)
        key = (draft.section_id, draft.number)
        skipped = self._context is not None and key in self._context.approved_keys
        return PersistedQuestion(question_id=uuid4(), skipped_because_approved=skipped)

    async def finish_run(
        self,
        *,
        raw_json: Mapping[str, Any],
        keep: Sequence[tuple[UUID, str]],
        meta: ParsedDocumentMeta,
    ) -> Sequence[str]:
        self._note_write("finish_run", raw_json=raw_json, keep=tuple(keep), meta=meta)
        return self.finish_run_dropped_keys

    async def finalize(self, decision: TerminalDecision) -> None:
        self._note_write("finalize", decision=decision)
        self.finalized = decision

    async def renew_lease(self) -> bool:
        self._note_write("renew_lease")
        self.renew_count += 1
        return True

    async def release_lease(self) -> None:
        self._note_write("release_lease")
        self.lease_released = True


class FakeCropper:
    """``ImageCropPort`` 的内存假实现：返回固定的 ``CropResult``，记录每次调用。

    ``fail_on_call``（1-based，即第几次 ``crop()`` 调用）配合 ``fail_error`` 用来演练
    "一道题多张图，裁到中间一张失败"的场景——`FakeExtractionRepository` 的
    ``raise_lease_lost_on`` 只能模拟 ``persist_question`` 本身失败，覆盖不到裁剪循环
    内部中途失败这条路径。计数器跨整个 cropper 实例的生命周期累加，不按题目重置。
    """

    def __init__(
        self,
        *,
        result: CropResult | None = None,
        fail_on_call: int | None = None,
        fail_error: Exception | None = None,
    ) -> None:
        self.result = result or CropResult(
            data=b"\x89PNG\r\n\x1a\n-fake-crop-bytes-",
            content_type="image/png",
            width=10,
            height=10,
        )
        self.calls: list[tuple[bytes, PercentBox]] = []
        self._fail_on_call = fail_on_call
        self._fail_error = fail_error or RuntimeError("FakeCropper: 模拟裁剪失败")

    async def crop(self, page_image: bytes, box: PercentBox) -> CropResult:
        self.calls.append((page_image, box))
        if self._fail_on_call is not None and len(self.calls) == self._fail_on_call:
            raise self._fail_error
        return self.result
