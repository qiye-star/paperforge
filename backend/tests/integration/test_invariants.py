"""三个领域不变量（docs/rebuild/04 §4），针对 0002_invariants.py 建出的真实

PL/pgSQL 触发器。验收门的原话是"触发器按预期纠正非法状态"——自愈，不是拒绝，
所以这里断言的是写入后读回的值被纠正了，而不是断言写入抛异常。
"""

from __future__ import annotations

from sqlalchemy import text

# ── 不变量 1：approved 与 needs_human_review 互斥 ──────────────────────────


async def test_approved_insert_clears_needs_human_review(seed) -> None:
    bundle = await seed.bundle()
    section = bundle.section
    question = await seed.question(
        bundle.document, section, "1", status="approved", needs_human_review=True
    )
    await seed.session.refresh(question)
    assert question.needs_human_review is False


async def test_approved_insert_with_null_needs_human_review_becomes_false(seed) -> None:
    """COALESCE(NEW.needs_human_review, TRUE) 分支——NULL 也被当成"需要复核"处理，

    approved 时同样纠正为 FALSE。
    """
    bundle = await seed.bundle()
    question = await seed.question(
        bundle.document, bundle.section, "1", status="approved", needs_human_review=None
    )
    await seed.session.refresh(question)
    assert question.needs_human_review is False


async def test_update_to_approved_clears_needs_human_review(seed) -> None:
    bundle = await seed.bundle()
    question = await seed.question(
        bundle.document, bundle.section, "1", status="pending", needs_human_review=True
    )
    question.status = "approved"
    await seed.session.flush()
    await seed.session.refresh(question)
    assert question.needs_human_review is False


async def test_setting_needs_human_review_on_approved_row_is_corrected(seed) -> None:
    """已经 approved 的题目，之后再把 needs_human_review 单独改成 True，

    触发器仍要纠正回 False——approved 是终态，不允许再被标记需要复核。
    """
    bundle = await seed.bundle()
    question = await seed.question(bundle.document, bundle.section, "1", status="approved")
    await seed.session.refresh(question)
    assert question.needs_human_review is False

    question.needs_human_review = True
    await seed.session.flush()
    await seed.session.refresh(question)
    assert question.needs_human_review is False


async def test_non_approved_status_keeps_needs_human_review_true(seed) -> None:
    """反向对照：触发器只纠正 approved 分支，不越界纠正其它状态。"""
    bundle = await seed.bundle()
    question = await seed.question(
        bundle.document, bundle.section, "1", status="pending", needs_human_review=True
    )
    await seed.session.refresh(question)
    assert question.needs_human_review is True


# ── 不变量 2：文档失败时撤销其已审题目 ──────────────────────────────────


async def test_document_failed_unapproves_its_approved_questions(seed) -> None:
    bundle = await seed.bundle()
    question = await seed.question(bundle.document, bundle.section, "1", status="approved")
    await seed.session.refresh(question)
    assert question.status == "approved"

    bundle.document.status = "failed"
    await seed.session.flush()
    await seed.session.refresh(question)
    assert question.status == "needs_attention"
    assert question.needs_human_review is True


async def test_document_failed_leaves_other_documents_untouched(seed) -> None:
    bundle_a = await seed.bundle()
    bundle_b = await seed.bundle()
    q_active = await seed.question(bundle_a.document, bundle_a.section, "1", status="approved")
    q_old = await seed.question(bundle_b.document, bundle_b.section, "1", status="approved")

    bundle_a.document.status = "failed"
    await seed.session.flush()
    await seed.session.refresh(q_active)
    await seed.session.refresh(q_old)

    assert q_active.status == "needs_attention"
    assert q_old.status == "approved"  # 另一份文档的题目不受影响


async def test_document_already_failed_does_not_refire(seed) -> None:
    """OLD.status IS DISTINCT FROM 'failed' 守卫——已经是 failed 的文档再次保存，

    不应该重复触碰其题目的 updated_at（会掩盖真实的编辑时间线）。
    """
    bundle = await seed.bundle()
    question = await seed.question(bundle.document, bundle.section, "1", status="approved")
    bundle.document.status = "failed"
    await seed.session.flush()
    await seed.session.refresh(question)
    first_updated_at = question.updated_at

    # 文档已经是 failed，再存一次（比如只是改了 error 字段），题目不应再被触碰。
    bundle.document.error = "重复保存"
    await seed.session.flush()
    await seed.session.refresh(question)
    assert question.updated_at == first_updated_at


async def test_document_failed_does_not_touch_pending_questions(seed) -> None:
    bundle = await seed.bundle()
    question = await seed.question(bundle.document, bundle.section, "1", status="pending")
    bundle.document.status = "failed"
    await seed.session.flush()
    await seed.session.refresh(question)
    assert question.status == "pending"  # 只撤销 approved 的，pending 的不受影响


async def test_two_triggers_compose(seed) -> None:
    """不变量 2 的 UPDATE 会写 status='needs_attention', needs_human_review=TRUE，

    这本身会重新触发不变量 1 的 BEFORE UPDATE OF status, needs_human_review。
    内层调用看到 NEW.status='needs_attention'（不是 'approved'），条件为假，
    空操作——不递归也不把 needs_human_review 悄悄改回 False。
    """
    bundle = await seed.bundle()
    question = await seed.question(bundle.document, bundle.section, "1", status="approved")
    bundle.document.status = "failed"
    await seed.session.flush()
    await seed.session.refresh(question)
    assert question.status == "needs_attention"
    assert question.needs_human_review is True


async def test_trigger_functions_and_triggers_exist_in_catalog(catalog_conn) -> None:
    functions = (
        await catalog_conn.execute(
            text(
                "SELECT proname FROM pg_proc WHERE proname IN "
                "('enforce_approved_is_reviewed', 'unapprove_questions_on_document_failure')"
            )
        )
    ).scalars().all()
    assert set(functions) == {"enforce_approved_is_reviewed", "unapprove_questions_on_document_failure"}

    triggers = (
        await catalog_conn.execute(
            text(
                "SELECT tgname FROM pg_trigger WHERE tgname IN "
                "('questions_approved_is_reviewed_ins', 'questions_approved_is_reviewed_upd', "
                "'documents_failed_unapproves')"
            )
        )
    ).scalars().all()
    assert set(triggers) == {
        "questions_approved_is_reviewed_ins",
        "questions_approved_is_reviewed_upd",
        "documents_failed_unapproves",
    }
