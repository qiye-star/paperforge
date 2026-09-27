"""``jianti-admin backfill-fingerprints``：给 10f 之前入过队的文档补逐页文字指纹（docs/rebuild/10f §三）。"""

from __future__ import annotations

from jianti_adapters.admin.backfill_fingerprints import apply_fingerprint_plan, build_fingerprint_plan
from jianti_domains.ingestion.document_dedup import page_fingerprint
from tests.integration._seed import SeedFactory

_TEXT = "第{}页 这里是题目文字，长度足够参与整卷内容查重的比较"


async def test_backfill_fills_only_queued_documents_without_fingerprints(seed: SeedFactory) -> None:
    tenant = await seed.tenant(kind="school")
    other = await seed.tenant(kind="school")
    complete = await seed.document(tenant.id, status="complete", page_count=2)
    for n in (1, 2):
        await seed.page(complete, n, text_layer={"text": _TEXT.format(n)})
    uploading = await seed.document(tenant.id, status="uploading", page_count=1)
    already = await seed.document(tenant.id, status="reviewing", page_count=1, page_fingerprints=[None])
    foreign = await seed.document(other.id, status="complete", page_count=1)

    plan = await build_fingerprint_plan(seed.session, tenant_id=tenant.id)
    assert plan.document_ids == (complete.id,)

    assert await apply_fingerprint_plan(seed.session, plan) == 1
    await seed.session.refresh(complete)
    assert complete.page_fingerprints == [page_fingerprint(_TEXT.format(n)) for n in (1, 2)]
    for untouched, expected in ((uploading, None), (already, [None]), (foreign, None)):
        await seed.session.refresh(untouched)
        assert untouched.page_fingerprints == expected

    assert (await build_fingerprint_plan(seed.session, tenant_id=tenant.id)).document_ids == ()
