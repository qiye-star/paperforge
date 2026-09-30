"""题目溯源取数在真实 PostgreSQL 上（docs/plan/14 R3）：分组去重计数、``adopted_from_id`` SET NULL。"""

from __future__ import annotations

from decimal import Decimal

from sqlalchemy import delete

from jianti_adapters.bank.public_bank import adopt_question
from jianti_adapters.bank.trace import (
    trace_own_school_question,
    trace_public_question,
    trace_school_question_for_ops,
)
from jianti_adapters.db.models import PaperItem, Question
from jianti_adapters.papers.repository import write_items
from jianti_adapters.storage.memory import InMemoryStorage
from jianti_domains.papers.items import ItemSpec
from tests.integration._seed import SeedFactory


async def test_trace_on_postgres_counts_distinct_and_survives_source_deletion(seed: SeedFactory) -> None:
    storage = InMemoryStorage()
    school = await seed.tenant(kind="school", name="集成一中")
    other = await seed.tenant(kind="school", name="集成二中")
    uploader = await seed.user(email="trace-up@example.com")
    document = await seed.document(school.id, name="集成期中卷", status="complete", created_by=uploader.id)
    section = await seed.section(document, ordinal=1, label="选择题")
    source = await seed.question(document, section, "9", status="approved", visibility="school")

    own_paper = await seed.paper(school, title="本校卷")
    await write_items(
        seed.session, tenant_id=school.id, paper_id=own_paper.id,
        items=[ItemSpec(source.id, "objective", Decimal(4))],
    )  # fmt: skip
    pool = await trace_school_question_for_ops(seed.session, source)
    assert [s.key for s in pool.steps] == ["source_school", "uploaded", "reviewed", "shared", "referenced"]
    assert pool.total_papers == 1 and pool.papers[0].tenant_name == "集成一中"

    own = await trace_own_school_question(seed.session, tenant_id=school.id, question=source)
    assert own.papers[0].tenant_name is None
    foreign = await trace_own_school_question(seed.session, tenant_id=other.id, question=source)
    assert foreign.total_papers == 0

    copy = (await adopt_question(seed.session, storage, source_question_id=source.id)).question
    paper = await seed.paper(other, title="别校卷")
    await write_items(
        seed.session, tenant_id=other.id, paper_id=paper.id,
        items=[ItemSpec(copy.id, "objective", Decimal(4))],
    )  # fmt: skip
    public = await trace_public_question(seed.session, copy)
    assert [s.key for s in public.steps][-2:] == ["adopted", "referenced"]
    assert public.steps[-1].school_count == 1 and public.steps[-1].paper_count == 1

    # 源题被引用时删不掉，先撤掉本校试卷条目再删（FK SET NULL 使 adopted_from_id 置空）。
    await seed.session.execute(delete(PaperItem).where(PaperItem.question_id == source.id))
    await seed.session.execute(delete(Question).where(Question.id == source.id))
    await seed.session.refresh(copy)
    assert copy.adopted_from_id is None
    orphan = await trace_public_question(seed.session, copy)
    assert [s.key for s in orphan.steps] == ["adopted", "referenced"]
    assert orphan.steps[0].source_deleted is True
