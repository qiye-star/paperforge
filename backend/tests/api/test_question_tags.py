"""``GET /tags`` 与 ``PUT /questions/{id}/tags`` —— 标签按名 get-or-create（10 Task 14B）。

补的是 T14 调研发现的阶段级缺口：契约里此前**没有任何标签端点**，``PATCH /questions/{id}``
的 ``tagIds`` 又只接受本租户**已存在**的标签 UUID，于是规格验收 28「标签只能从该学段学科的
目录中选」走不通——客户端能从 ``@jianti/domain`` 的 ``presetTags(subject, stage)`` 算出目录
名字，却没有任何入口把它变成题上的标签。

覆盖：

- ``GET /tags`` 只返回本租户的标签、按名称排序（另一租户的同名标签不可见）。
- get-or-create：新名创建 ``tags`` 行并挂上；同名重复提交**幂等**（不新增行、结果一致）。
- 并发：``tags`` 的 ``UniqueConstraint(tenant_id, name)`` 与 ``question_tags`` 的复合主键
  在预检失手时的两条 ``IntegrityError`` 恢复路径（见下方"并发覆盖"一节）。
- 替换：整集替换、空数组清空、``tags`` 表里不再被引用的行**仍在**。
- 校验：空串/纯空白 → 422；单项 >50 字符 → 422；去重后 >20 → 422；重复名只挂一次；
  strip 前后同一个名字。
- 跨租户题目 → 404 且不创建任何 ``tags`` 行。
- 与 ``PATCH tagIds`` 的一致性：同一组标签经两条路径得到相同的 ``question_tags``。

**全部断言打库**（``session_factory`` 直查），不只看状态码——"没新增行"这件事只有行状态能
证明（同 ``test_questions_edit.py``/``test_question_regions.py`` 的约定）。

## 并发覆盖：为什么不是"真双连接并发"

api 这批测试跑在内存 SQLite 上、``StaticPool`` 让所有会话共享**一条**连接，两个协程只会被
串行化——在那里写"两个并发 PUT 只留一行"的测试会因为请求被串行执行而假绿，证明不了竞态窗口
（这正是 T1B 把真正的多连接竞态测试放进 ``tests/integration/test_document_dedup_race.py``
的理由）。本任务的约束是普通唯一约束（不是 SQLite 建不出来的局部唯一索引），SQLite **确实
会**在冲突时抛 ``IntegrityError``——所以这里不伪造并发，而是把**预检**换成"第一次撒谎"的
包装，强制代码带着一个已存在的行走到 INSERT，从而真的撞上那条约束、真的走恢复分支。三条
测试都断言：响应 200、库里没有多出来的行；第三条（"半匹配"形状）额外钉住恢复分支必须验证
**完整**目标状态——只有 ``wanted == settled`` 才算达成，否则"请求删标签"会在并发下 200 返回、
标签却仍挂着。这是 T1B 认可的那种"能真的失败的覆盖"，不是断言不到行为的假绿。
"""

from __future__ import annotations

from typing import Any, NamedTuple
from uuid import UUID, uuid4

import pytest
import pytest_asyncio
from httpx import AsyncClient
from sqlalchemy import func, select
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from jianti_adapters.bank import tags as bank_tags
from jianti_adapters.db.models.bank import Question, QuestionTag, Tag
from jianti_api.routers import tags as tags_router
from tests.api.conftest import MintTokenFn, SeededQuestions, SeededTeacher

SessionFactory = async_sessionmaker[AsyncSession]


def _auth(token: str) -> dict[str, str]:
    return {"Authorization": f"Bearer {token}"}


# ── 夹具与直查辅助 ───────────────────────────────────────────


class SeededHomeTags(NamedTuple):
    """home 租户三个标签 + other 租户一个标签（用来验证 ``GET /tags`` 不跨租户泄漏）。"""

    names: list[str]
    foreign_name: str


@pytest_asyncio.fixture(loop_scope="session")
async def seeded_home_tags(session_factory: SessionFactory, seeded_teacher: SeededTeacher) -> SeededHomeTags:
    """按``标签C``/``标签A``/``标签B``的顺序插入——故意打乱，让"按名称排序"这条断言有效。"""
    async with session_factory() as session:
        session.add_all(
            [
                Tag(tenant_id=seeded_teacher.home_tenant.id, name="标签C"),
                Tag(tenant_id=seeded_teacher.home_tenant.id, name="标签A"),
                Tag(tenant_id=seeded_teacher.home_tenant.id, name="标签B"),
                Tag(tenant_id=seeded_teacher.other_tenant.id, name="标签A"),
            ]
        )
        await session.commit()
    return SeededHomeTags(names=["标签A", "标签B", "标签C"], foreign_name="标签A")


async def _tag_rows(
    session_factory: SessionFactory, *, tenant_id: UUID, names: list[str] | None = None
) -> list[Tag]:
    """该租户的 ``tags`` 行（可选按名字收窄）——"有没有新增行"的硬证据。"""
    async with session_factory() as session:
        stmt = select(Tag).where(Tag.tenant_id == tenant_id)
        if names is not None:
            stmt = stmt.where(Tag.name.in_(names))
        return list((await session.execute(stmt.order_by(Tag.name))).scalars().all())


async def _tag_count(session_factory: SessionFactory, *, tenant_id: UUID) -> int:
    async with session_factory() as session:
        return (
            await session.execute(select(func.count()).select_from(Tag).where(Tag.tenant_id == tenant_id))
        ).scalar_one()


async def _tag_ids_of(
    session_factory: SessionFactory, *, tenant_id: UUID, question_id: UUID
) -> set[UUID]:
    """该租户在某题上的 ``question_tags`` 的 ``tag_id`` 集合。

    ``tenant_id`` 谓词与 ``_tag_rows``/``_tag_count`` 一样是租户作用域——``question_tags``
    自己带 ``tenant_id``，直查时不带它就不是这条表的真实形状（与端点里
    ``_load_question_tag_links`` 的租户谓词对齐）。
    """
    async with session_factory() as session:
        rows = (
            await session.execute(
                select(QuestionTag.tag_id).where(
                    QuestionTag.tenant_id == tenant_id,
                    QuestionTag.question_id == question_id,
                )
            )
        ).scalars()
        return set(rows)


def _put_tags(client: AsyncClient, token: str, question_id: UUID, names: list[str]) -> Any:
    return client.put(f"/questions/{question_id}/tags", headers=_auth(token), json={"names": names})


# ── GET /tags ──────────────────────────────────────────────


async def test_list_tags_is_tenant_scoped_and_sorted_by_name(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    seeded_home_tags: SeededHomeTags,
) -> None:
    """本租户三个标签按名称升序；另一租户的同名标签不可见。"""
    response = await client.get("/tags", headers=_auth(mint_token()))

    assert response.status_code == 200, response.text
    assert [tag["name"] for tag in response.json()] == ["标签A", "标签B", "标签C"]


async def test_list_tags_is_empty_for_a_fresh_tenant(
    client: AsyncClient, mint_token: MintTokenFn, seeded_teacher: SeededTeacher
) -> None:
    """一条 ``tags`` 行都没有时返回 ``[]``（不是 null、不是 404）。"""
    response = await client.get("/tags", headers=_auth(mint_token()))

    assert response.status_code == 200, response.text
    assert response.json() == []


async def test_list_tags_requires_auth(client: AsyncClient) -> None:
    response = await client.get("/tags")
    assert response.status_code == 401


# ── get-or-create 与幂等 ────────────────────────────────────


async def test_put_creates_new_tags_and_links_them(
    client: AsyncClient,
    session_factory: SessionFactory,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    seeded_questions: SeededQuestions,
) -> None:
    """两个本租户还没用过的名字 → 200，``tags`` 新增两行、题目挂上两行。

    请求顺序刻意与排序结果相反，证明回执是**按 name** 而不是按请求顺序（与读路径同序）。
    """
    question = seeded_questions.questions[0]
    before = await _tag_count(session_factory, tenant_id=seeded_teacher.home_tenant.id)

    response = await _put_tags(client, mint_token(), question.id, ["新标签甲", "新标签乙"])

    assert response.status_code == 200, response.text
    assert [tag["name"] for tag in response.json()] == ["新标签乙", "新标签甲"]
    assert await _tag_count(session_factory, tenant_id=seeded_teacher.home_tenant.id) == before + 2

    created = await _tag_rows(
        session_factory,
        tenant_id=seeded_teacher.home_tenant.id,
        names=["新标签乙", "新标签甲"],
    )
    assert len(created) == 2
    assert all(row.tenant_id == seeded_teacher.home_tenant.id for row in created)
    assert await _tag_ids_of(
        session_factory, tenant_id=seeded_teacher.home_tenant.id, question_id=question.id
    ) == {row.id for row in created}


async def test_put_same_names_again_is_idempotent(
    client: AsyncClient,
    session_factory: SessionFactory,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    seeded_questions: SeededQuestions,
) -> None:
    """同一个 ``names`` 重复提交：不新增 ``tags`` 行、``question_tags`` 结果一致、回执一致。"""
    question = seeded_questions.questions[0]
    names = ["幂等标签甲", "幂等标签乙"]

    first = await _put_tags(client, mint_token(), question.id, names)
    assert first.status_code == 200, first.text
    count_after_first = await _tag_count(session_factory, tenant_id=seeded_teacher.home_tenant.id)
    links_after_first = await _tag_ids_of(
        session_factory, tenant_id=seeded_teacher.home_tenant.id, question_id=question.id
    )

    second = await _put_tags(client, mint_token(), question.id, names)

    assert second.status_code == 200, second.text
    assert second.json() == first.json()
    assert await _tag_count(session_factory, tenant_id=seeded_teacher.home_tenant.id) == count_after_first
    assert (
        await _tag_ids_of(
            session_factory, tenant_id=seeded_teacher.home_tenant.id, question_id=question.id
        )
        == links_after_first
    )


async def test_put_reuses_an_existing_tag_row(
    client: AsyncClient,
    session_factory: SessionFactory,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    seeded_questions: SeededQuestions,
    seeded_home_tags: SeededHomeTags,
) -> None:
    """已经存在的名字复用原行（不新建、不重名），并且 strip 后同名也算同一个。"""
    question = seeded_questions.questions[0]
    before = await _tag_count(session_factory, tenant_id=seeded_teacher.home_tenant.id)

    response = await _put_tags(client, mint_token(), question.id, ["  标签A  "])

    assert response.status_code == 200, response.text
    assert [tag["name"] for tag in response.json()] == ["标签A"]
    assert await _tag_count(session_factory, tenant_id=seeded_teacher.home_tenant.id) == before
    existing = await _tag_rows(session_factory, tenant_id=seeded_teacher.home_tenant.id, names=["标签A"])
    assert len(existing) == 1
    assert await _tag_ids_of(
        session_factory, tenant_id=seeded_teacher.home_tenant.id, question_id=question.id
    ) == {existing[0].id}


async def test_put_duplicate_names_link_once(
    client: AsyncClient,
    session_factory: SessionFactory,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    seeded_questions: SeededQuestions,
) -> None:
    """重复名去重后只挂一次——不去重会在 ``question_tags`` 的复合主键上撞车。"""
    question = seeded_questions.questions[0]
    before = await _tag_count(session_factory, tenant_id=seeded_teacher.home_tenant.id)

    response = await _put_tags(client, mint_token(), question.id, ["重复名", "重复名", "重复名"])

    assert response.status_code == 200, response.text
    assert [tag["name"] for tag in response.json()] == ["重复名"]
    assert await _tag_count(session_factory, tenant_id=seeded_teacher.home_tenant.id) == before + 1
    linked = await _tag_ids_of(
        session_factory, tenant_id=seeded_teacher.home_tenant.id, question_id=question.id
    )
    assert len(linked) == 1


async def test_put_works_on_an_approved_question(
    client: AsyncClient,
    session_factory: SessionFactory,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    seeded_questions: SeededQuestions,
) -> None:
    """**已审题目没有额外保护**：标签是审核工作台的正常编辑面（与 ``answer`` 的保护不同）。

    ``seeded_questions`` 的题目状态就是 ``approved``——这条测试钉住"标签不因题目已审而被拒"。
    """
    question = seeded_questions.questions[0]
    async with session_factory() as session:
        status = (
            await session.execute(select(Question.status).where(Question.id == question.id))
        ).scalar_one()
    assert status.value == "approved"

    response = await _put_tags(client, mint_token(), question.id, ["审后归类"])

    assert response.status_code == 200, response.text
    assert [tag["name"] for tag in response.json()] == ["审后归类"]


# ── 替换语义：整集替换 / 空数组清空 / 不删词表 ─────────────────


async def test_put_replaces_the_whole_set_but_keeps_unreferenced_tag_rows(
    client: AsyncClient,
    session_factory: SessionFactory,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    seeded_questions: SeededQuestions,
) -> None:
    """先挂 1、2，再 ``PUT ["标签2","标签3"]`` → 题上只剩 2、3；``tags`` 表里 1 那行**仍在**。"""
    question = seeded_questions.questions[0]

    first = await _put_tags(client, mint_token(), question.id, ["标签1", "标签2"])
    assert first.status_code == 200, first.text
    row_a = (await _tag_rows(session_factory, tenant_id=seeded_teacher.home_tenant.id, names=["标签1"]))[0]

    second = await _put_tags(client, mint_token(), question.id, ["标签2", "标签3"])

    assert second.status_code == 200, second.text
    assert [tag["name"] for tag in second.json()] == ["标签2", "标签3"]
    # 题上只剩 2、3 两行链接。
    remaining = await _tag_rows(
        session_factory, tenant_id=seeded_teacher.home_tenant.id, names=["标签2", "标签3"]
    )
    assert await _tag_ids_of(
        session_factory, tenant_id=seeded_teacher.home_tenant.id, question_id=question.id
    ) == {row.id for row in remaining}

    # 1 不再被引用，但它仍是本租户词表里的一行。
    still_there = await _tag_rows(session_factory, tenant_id=seeded_teacher.home_tenant.id, names=["标签1"])
    assert [row.id for row in still_there] == [row_a.id]
    assert row_a.id not in await _tag_ids_of(
        session_factory, tenant_id=seeded_teacher.home_tenant.id, question_id=question.id
    )


async def test_put_empty_names_clears_tags_but_keeps_tag_rows(
    client: AsyncClient,
    session_factory: SessionFactory,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    seeded_questions: SeededQuestions,
) -> None:
    """``PUT []`` 清空该题标签；``tags`` 词表一行不少。"""
    question = seeded_questions.questions[0]
    seeded = await _put_tags(client, mint_token(), question.id, ["待清空"])
    assert seeded.status_code == 200, seeded.text
    count_before = await _tag_count(session_factory, tenant_id=seeded_teacher.home_tenant.id)

    response = await _put_tags(client, mint_token(), question.id, [])

    assert response.status_code == 200, response.text
    assert response.json() == []
    assert (
        await _tag_ids_of(
            session_factory, tenant_id=seeded_teacher.home_tenant.id, question_id=question.id
        )
        == set()
    )
    assert await _tag_count(session_factory, tenant_id=seeded_teacher.home_tenant.id) == count_before


async def test_put_is_not_affecting_other_questions_tags(
    client: AsyncClient,
    session_factory: SessionFactory,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    seeded_questions: SeededQuestions,
) -> None:
    """替换只落在路径上的那道题——同租户另一道题的标签不受影响。"""
    target = seeded_questions.questions[0]
    neighbour = seeded_questions.questions[1]
    second = await _put_tags(client, mint_token(), neighbour.id, ["邻居标签"])
    assert second.status_code == 200, second.text
    neighbour_links = await _tag_ids_of(
        session_factory, tenant_id=seeded_teacher.home_tenant.id, question_id=neighbour.id
    )

    response = await _put_tags(client, mint_token(), target.id, ["目标标签"])
    assert response.status_code == 200, response.text

    assert await _tag_ids_of(
        session_factory, tenant_id=seeded_teacher.home_tenant.id, question_id=neighbour.id
    ) == neighbour_links


# ── 校验：全部类型化 422 ────────────────────────────────────


@pytest.mark.parametrize("bad_names", [[""], ["   "], ["标签甲", "  "], ["\n\t"]])
async def test_put_blank_name_is_422(
    client: AsyncClient,
    session_factory: SessionFactory,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    seeded_questions: SeededQuestions,
    bad_names: list[str],
) -> None:
    """空串 / 纯空白项 → 422，且一个 ``tags`` 行都不创建（校验先于任何写入）。"""
    before = await _tag_count(session_factory, tenant_id=seeded_teacher.home_tenant.id)

    response = await _put_tags(client, mint_token(), seeded_questions.questions[0].id, bad_names)

    assert response.status_code == 422, response.text
    assert response.json()["code"] == "validation_failed"
    assert await _tag_count(session_factory, tenant_id=seeded_teacher.home_tenant.id) == before


async def test_put_name_over_50_chars_is_422(
    client: AsyncClient, mint_token: MintTokenFn, seeded_questions: SeededQuestions
) -> None:
    response = await _put_tags(client, mint_token(), seeded_questions.questions[0].id, ["长" * 51])
    assert response.status_code == 422, response.text
    assert response.json()["code"] == "validation_failed"


async def test_put_exactly_50_chars_is_accepted(
    client: AsyncClient,
    session_factory: SessionFactory,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    seeded_questions: SeededQuestions,
) -> None:
    """边界是闭区间：50 字符合法（不是 49）。"""
    name = "长" * 50
    response = await _put_tags(client, mint_token(), seeded_questions.questions[0].id, [name])

    assert response.status_code == 200, response.text
    assert [tag["name"] for tag in response.json()] == [name]


async def test_put_more_than_20_names_is_422_not_truncated(
    client: AsyncClient,
    session_factory: SessionFactory,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    seeded_questions: SeededQuestions,
) -> None:
    before = await _tag_count(session_factory, tenant_id=seeded_teacher.home_tenant.id)
    names = [f"批量标签{index}" for index in range(21)]

    response = await _put_tags(client, mint_token(), seeded_questions.questions[0].id, names)

    assert response.status_code == 422, response.text
    assert response.json()["code"] == "validation_failed"
    assert await _tag_count(session_factory, tenant_id=seeded_teacher.home_tenant.id) == before


async def test_put_20_names_after_dedup_is_accepted(
    client: AsyncClient,
    session_factory: SessionFactory,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    seeded_questions: SeededQuestions,
) -> None:
    """上限计的是**去重后**的个数：20 个不同的名字 + 重复项仍然合法，且落定的就是这 20 个。"""
    question = seeded_questions.questions[0]
    names = [f"批量标签{index}" for index in range(20)] + ["批量标签0"]

    response = await _put_tags(client, mint_token(), question.id, names)

    assert response.status_code == 200, response.text
    assert len(response.json()) == 20
    created = await _tag_rows(session_factory, tenant_id=seeded_teacher.home_tenant.id, names=names[:20])
    settled = {row.id for row in created}
    assert len(settled) == 20
    assert {tag["id"] for tag in response.json()} == {str(tag_id) for tag_id in settled}
    assert (
        await _tag_ids_of(
            session_factory, tenant_id=seeded_teacher.home_tenant.id, question_id=question.id
        )
        == settled
    )


async def test_put_rejects_unknown_field(
    client: AsyncClient, mint_token: MintTokenFn, seeded_questions: SeededQuestions
) -> None:
    """``extra="forbid"``：``tagIds`` 不是这个请求体的字段（那是 ``PATCH`` 的路径）。"""
    response = await client.put(
        f"/questions/{seeded_questions.questions[0].id}/tags",
        headers=_auth(mint_token()),
        json={"names": ["甲"], "tagIds": [str(uuid4())]},
    )
    assert response.status_code == 422
    assert response.json()["code"] == "validation_failed"


async def test_put_missing_names_field_is_422(
    client: AsyncClient, mint_token: MintTokenFn, seeded_questions: SeededQuestions
) -> None:
    response = await client.put(
        f"/questions/{seeded_questions.questions[0].id}/tags",
        headers=_auth(mint_token()),
        json={},
    )
    assert response.status_code == 422
    assert response.json()["code"] == "validation_failed"


async def test_put_non_string_name_is_422(
    client: AsyncClient, mint_token: MintTokenFn, seeded_questions: SeededQuestions
) -> None:
    response = await client.put(
        f"/questions/{seeded_questions.questions[0].id}/tags",
        headers=_auth(mint_token()),
        json={"names": ["甲", 7]},
    )
    assert response.status_code == 422
    assert response.json()["code"] == "validation_failed"


# ── 跨租户 / 不存在 ─────────────────────────────────────────


async def test_put_cross_tenant_question_is_404_and_creates_no_tags(
    client: AsyncClient,
    session_factory: SessionFactory,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    seeded_questions: SeededQuestions,
) -> None:
    """他校的题 → 404（不是 403），且不给本租户建出任何新标签。"""
    before = await _tag_count(session_factory, tenant_id=seeded_teacher.home_tenant.id)

    response = await _put_tags(client, mint_token(), seeded_questions.other_question.id, ["越权标签"])

    assert response.status_code == 404, response.text
    assert response.json()["code"] == "not_found"
    assert await _tag_count(session_factory, tenant_id=seeded_teacher.home_tenant.id) == before
    assert (
        await _tag_ids_of(
            session_factory,
            tenant_id=seeded_teacher.home_tenant.id,
            question_id=seeded_questions.other_question.id,
        )
        == set()
    )


async def test_put_missing_question_is_404(
    client: AsyncClient,
    session_factory: SessionFactory,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
) -> None:
    before = await _tag_count(session_factory, tenant_id=seeded_teacher.home_tenant.id)

    response = await _put_tags(client, mint_token(), uuid4(), ["无主标签"])

    assert response.status_code == 404, response.text
    assert await _tag_count(session_factory, tenant_id=seeded_teacher.home_tenant.id) == before


async def test_put_requires_auth(client: AsyncClient, seeded_questions: SeededQuestions) -> None:
    response = await client.put(f"/questions/{seeded_questions.questions[0].id}/tags", json={"names": ["甲"]})
    assert response.status_code == 401


# ── 并发恢复路径（预检撒谎 → 真的撞上唯一约束 → 回查复用既有行）──


async def test_put_recovers_when_tag_insert_hits_the_unique_constraint(
    client: AsyncClient,
    session_factory: SessionFactory,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    seeded_questions: SeededQuestions,
    seeded_home_tags: SeededHomeTags,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """``tags`` 的 ``UniqueConstraint(tenant_id, name)`` 是并发 get-or-create 的兜底。

    把预检 ``load_existing_tags`` 换成"第一次返回空"的包装，强制代码带着一个**已存在**的
    名字走到 INSERT——这是 HTTP 这一层能构造出的、真正走进 ``insert_tag`` 的
    ``except IntegrityError`` 分支的唯一办法（同 ``test_patch_integrity_error_path_is_translated_to_409``
    的手法）。断言：200、回执是**既有**那行、``tags`` 没有多出来的行。
    """
    # 两个函数在 ``jianti_adapters.bank.tags``（Task 9 从路由挪过去公开），打桩打在那个模块上。
    real_precheck = bank_tags.load_existing_tags
    precheck_calls = {"count": 0}

    async def _flaky(session: Any, *, tenant_id: UUID, names: Any) -> dict[str, Tag]:
        precheck_calls["count"] += 1
        if precheck_calls["count"] == 1:
            return {}
        return await real_precheck(session, tenant_id=tenant_id, names=names)

    # 再包一层 ``insert_tag`` 只用来数它被调用了几次——**真实现照常执行**，所以约束冲突与
    # 回查都是真的。
    real_insert = bank_tags.insert_tag
    insert_calls = {"count": 0}

    async def _counting_insert(session: Any, *, tenant_id: UUID, name: str) -> Tag:
        insert_calls["count"] += 1
        return await real_insert(session, tenant_id=tenant_id, name=name)

    monkeypatch.setattr(bank_tags, "load_existing_tags", _flaky)
    monkeypatch.setattr(bank_tags, "insert_tag", _counting_insert)

    before = await _tag_count(session_factory, tenant_id=seeded_teacher.home_tenant.id)
    response = await _put_tags(client, mint_token(), seeded_questions.questions[0].id, ["标签A"])

    assert response.status_code == 200, response.text
    # 预检撒谎 → 代码真的走到 INSERT → 真的撞上唯一约束 → 回查复用既有行（没有那一步就是 500）。
    assert insert_calls["count"] == 1
    existing = await _tag_rows(session_factory, tenant_id=seeded_teacher.home_tenant.id, names=["标签A"])
    assert len(existing) == 1
    assert [tag["id"] for tag in response.json()] == [str(existing[0].id)]
    assert await _tag_count(session_factory, tenant_id=seeded_teacher.home_tenant.id) == before


async def test_put_recovers_when_link_insert_hits_the_primary_key(
    client: AsyncClient,
    session_factory: SessionFactory,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    seeded_questions: SeededQuestions,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """``question_tags`` 的复合主键 ``(question_id, tag_id)`` 在并发替换下的兜底。

    先让题挂上 ``标签A``，再把链接预检换成"第一次返回空"，强制代码对**已存在的配对**再插
    一次 → 撞复合主键 → 回查发现目标集合已达成 → 幂等返回。断言：200、只有一对链接。
    """
    question = seeded_questions.questions[0]
    seeded = await _put_tags(client, mint_token(), question.id, ["标签A"])
    assert seeded.status_code == 200, seeded.text
    existing_links = await _tag_ids_of(
        session_factory, tenant_id=seeded_teacher.home_tenant.id, question_id=question.id
    )

    real = tags_router._load_question_tag_links
    calls = {"count": 0}

    async def _flaky(session: Any, *, tenant_id: UUID, question_id: UUID) -> list[QuestionTag]:
        calls["count"] += 1
        if calls["count"] == 1:
            return []
        return await real(session, tenant_id=tenant_id, question_id=question_id)

    monkeypatch.setattr(tags_router, "_load_question_tag_links", _flaky)

    response = await _put_tags(client, mint_token(), question.id, ["标签A"])

    assert response.status_code == 200, response.text
    # 恰好两次：第 1 次是撒谎的预检（返回空），第 2 次是 ``IntegrityError`` 之后的回查——
    # 没有恢复分支就只有 1 次且会冒成 500。
    assert calls["count"] == 2
    assert (
        await _tag_ids_of(
            session_factory, tenant_id=seeded_teacher.home_tenant.id, question_id=question.id
        )
        == existing_links
    )


async def test_put_recovery_drops_an_unwanted_link_when_state_only_partially_matches(
    client: AsyncClient,
    session_factory: SessionFactory,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    seeded_questions: SeededQuestions,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """恢复分支必须验证**完整**目标状态（``wanted == settled``），不能只看"要的都在"。

    形状：题上先有 ``保留标签`` 与 ``丢弃标签``；把链接预检换成"第一次返回空"，于是代码以为
    题上没有任何链接、对已存在的 ``保留标签`` 配对再插一次 → 撞复合主键 → SAVEPOINT 回滚。
    回滚会把这一轮的 DELETE 一起撤掉，回查到的是 ``{保留标签} ∪ {丢弃标签}``——**wanted 在里
    面，但不想要的也还在**。守卫若写 ``wanted <= settled`` 就直接 return、200 返回，而
    ``丢弃标签`` 仍挂在题上（这就是被修的 bug）；``wanted == settled`` 不成立，于是带着真实状态
    重做一轮，把 ``丢弃标签`` 摘掉。

    断言 200 且题上**恰好**只剩 ``保留标签``——这就是"能真的失败"的覆盖：把守卫改回
    ``wanted <= settled``，这条会红（回执仍 200，但题上还挂着 ``丢弃标签``）。
    """
    question = seeded_questions.questions[0]
    seeded = await _put_tags(client, mint_token(), question.id, ["保留标签", "丢弃标签"])
    assert seeded.status_code == 200, seeded.text
    keep_id = (
        await _tag_rows(session_factory, tenant_id=seeded_teacher.home_tenant.id, names=["保留标签"])
    )[0].id
    drop_id = (
        await _tag_rows(session_factory, tenant_id=seeded_teacher.home_tenant.id, names=["丢弃标签"])
    )[0].id

    real = tags_router._load_question_tag_links
    calls = {"count": 0}

    async def _flaky(session: Any, *, tenant_id: UUID, question_id: UUID) -> list[QuestionTag]:
        calls["count"] += 1
        if calls["count"] == 1:
            return []
        return await real(session, tenant_id=tenant_id, question_id=question_id)

    monkeypatch.setattr(tags_router, "_load_question_tag_links", _flaky)

    response = await _put_tags(client, mint_token(), question.id, ["保留标签"])

    assert response.status_code == 200, response.text
    assert [tag["name"] for tag in response.json()] == ["保留标签"]
    # 第 1 次撒谎预检 → 第 2 次回查（部分匹配）→ 第 3 次重做前重读，恰好三次。
    assert calls["count"] == 3
    assert (
        await _tag_ids_of(
            session_factory, tenant_id=seeded_teacher.home_tenant.id, question_id=question.id
        )
        == {keep_id}
    )
    assert drop_id not in await _tag_ids_of(
        session_factory, tenant_id=seeded_teacher.home_tenant.id, question_id=question.id
    )


# ── 与 PATCH tagIds 的一致性 ────────────────────────────────


async def test_put_names_and_patch_tag_ids_land_in_the_same_links(
    client: AsyncClient,
    session_factory: SessionFactory,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    seeded_questions: SeededQuestions,
    seeded_home_tags: SeededHomeTags,
) -> None:
    """同一组标签经"按名"与"按 id"两条路径得到相同的 ``question_tags``。

    ``PATCH`` 的 ``tagIds`` 保持冻结原样（按 id 的调用路径），本端点服务"按名"的 UI 路径——
    两条路最终落到同一张表，结果必须一致，否则前端用哪条路会看到不同的标签集合。
    """
    question_ids = {
        row.name: row.id
        for row in await _tag_rows(
            session_factory, tenant_id=seeded_teacher.home_tenant.id, names=["标签B", "标签C"]
        )
    }
    by_name_question = seeded_questions.questions[0]
    by_id_question = seeded_questions.questions[1]
    token = mint_token()

    put_response = await _put_tags(client, token, by_name_question.id, ["标签B", "标签C"])
    assert put_response.status_code == 200, put_response.text

    patch_response = await client.patch(
        f"/questions/{by_id_question.id}",
        headers=_auth(token),
        json={"tagIds": [str(question_ids["标签B"]), str(question_ids["标签C"])]},
    )
    assert patch_response.status_code == 200, patch_response.text

    assert await _tag_ids_of(
        session_factory, tenant_id=seeded_teacher.home_tenant.id, question_id=by_name_question.id
    ) == await _tag_ids_of(
        session_factory, tenant_id=seeded_teacher.home_tenant.id, question_id=by_id_question.id
    )
    assert [tag["name"] for tag in put_response.json()] == [
        tag["name"] for tag in patch_response.json()["tags"]
    ]
