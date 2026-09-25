"""``question_assets(question_id, option_key)`` 的**部分**唯一索引，打真实 PostgreSQL。

``test_constraints.py`` 已经把这条索引的 INSERT 行为覆盖掉了（同题重复 ``option_key``
违例、多个 NULL 共存、跨题同键合法）——本文件是在它之上的**增量**，不重复那三条：

1. **索引定义本身是部分的**：查 ``pg_indexes.indexdef``，证明部署到库里的那条索引确实带
   ``WHERE option_key IS NOT NULL``，而不只是"行为看起来像部分唯一"。
   ``tests/api/conftest.py`` 的 ``_SQLITE_INCOMPATIBLE_INDEXES`` 之所以要摘掉它，前提
   正是这一条 WHERE 子句真实存在（SQLAlchemy 把 ``postgresql_where`` 编译到 SQLite 方言
   时会整句丢掉，把部分唯一降级成无条件唯一）；这条断言是那份测试替身说明的守门人。
2. **UPDATE 路径**：``PATCH /questions/{id}/assets/{asset_id}`` 改 ``optionKey`` 走的是
   UPDATE，不是 INSERT——"改成一个已被占用的键"必须同样被这条索引挡住。主键没变，
   约束照样生效这件事不是自动成立的（``option_key`` 不在唯一索引的第一列上时就会漏）。
3. **UPDATE 置回 NULL 不冲突**：部分性的另一半——把 B 的键清掉，即便 A 仍占着 ``A``。
4. **role 无关**：索引只看 ``(question_id, option_key)``，不看 ``role``——这正是
   ``routers/questions.py::_option_key_taken`` 的预检必须同样不带 role 条件的理由
   （离线时预检放行的写入会在 flush 时炸成 500）。
"""

from __future__ import annotations

from sqlalchemy import insert, text, update

from jianti_adapters.db.models.bank import QuestionAsset
from tests.integration._helpers import assert_violates

_INDEX_NAME = "uq_question_assets_question_id_option_key"


async def test_option_key_index_is_declared_partial(catalog_conn) -> None:
    """索引定义里必须有 ``WHERE ... option_key IS NOT NULL``——它是部分唯一，不是全局唯一。"""
    indexdef = (
        await catalog_conn.execute(
            text("SELECT indexdef FROM pg_indexes WHERE schemaname = 'public' AND indexname = :name"),
            {"name": _INDEX_NAME},
        )
    ).scalar_one()

    assert "UNIQUE" in indexdef
    assert "question_id" in indexdef
    assert "option_key IS NOT NULL" in indexdef, indexdef


async def test_second_non_null_option_key_on_same_question_violates(seed) -> None:
    """同题第二张挂着 ``A`` 的图（无论什么 role）——违例，约束名逐字对上。

    和 ``test_constraints.py::test_duplicate_option_key_on_same_question_violates_partial_unique``
    是同一条不变量；这里再钉一遍，是因为它同时是"索引被删掉就会红"的那条 canary。
    """
    bundle = await seed.bundle()
    question = await seed.question(bundle.document, bundle.section, "1")
    await seed.question_asset(question, role="option", option_key="A")

    dup_stmt = insert(QuestionAsset).values(
        tenant_id=question.tenant_id,
        question_id=question.id,
        kind="figure",
        role="option",
        option_key="A",
        bbox={"x": 0, "y": 0, "width": 10, "height": 10},
    )
    await assert_violates(seed.session, dup_stmt, constraint=_INDEX_NAME)


async def test_option_key_uniqueness_is_role_independent(seed) -> None:
    """普通的题图（``role='question'``）占着 ``A`` 时，选项图也拿不到 ``A``。

    这是接口层预检与数据库约束必须**逐字对齐**的地方：预检若加上 ``role='option'`` 的
    条件就会放行一个数据库仍会拒绝的写入，那条路径在 HTTP 层会冒成 500 而不是干净的 409。
    """
    bundle = await seed.bundle()
    question = await seed.question(bundle.document, bundle.section, "1")
    await seed.question_asset(question, role="question", option_key="A")

    dup_stmt = insert(QuestionAsset).values(
        tenant_id=question.tenant_id,
        question_id=question.id,
        kind="figure",
        role="option",
        option_key="A",
        bbox={"x": 0, "y": 0, "width": 10, "height": 10},
    )
    await assert_violates(seed.session, dup_stmt, constraint=_INDEX_NAME)


async def test_multiple_null_option_keys_coexist(seed) -> None:
    """第二个 NULL 不参与唯一性——这条是"SQLite 里的无条件唯一"与"PG 里的部分唯一"的分野。

    与 ``test_constraints.py`` 的同名断言重复是**有意**的：这条不变量是本文件存在的
    理由（索引一旦退化成无条件唯一，它先红），让这个文件能独立回答"部分性还在不在"，
    不必跨文件拼证据。
    """
    bundle = await seed.bundle()
    question = await seed.question(bundle.document, bundle.section, "1")
    await seed.question_asset(question, role="question", option_key=None)
    await seed.question_asset(question, role="answer", option_key=None)  # 不应报错


async def test_update_moving_option_key_onto_an_occupied_one_violates(seed) -> None:
    """``PATCH`` 的 UPDATE 路径：把 B 改成已被占用的 A —— 同样违例。

    这一步在接口层由"预检 + ``IntegrityError`` 翻译"两段守着（见
    ``tests/api/test_question_assets.py``），这里证明数据库那一半真的会挡。
    """
    bundle = await seed.bundle()
    question = await seed.question(bundle.document, bundle.section, "1")
    await seed.question_asset(question, role="option", option_key="A")
    second = await seed.question_asset(question, role="option", option_key="B")

    move_stmt = (
        update(QuestionAsset).where(QuestionAsset.id == second.id).values(option_key="A")
    )
    await assert_violates(seed.session, move_stmt, constraint=_INDEX_NAME)


async def test_update_clearing_option_key_to_null_is_allowed(seed) -> None:
    """UPDATE 置回 NULL 不受约束限制——"打散"（解开选项绑定）因此不需要先改别的行。"""
    bundle = await seed.bundle()
    question = await seed.question(bundle.document, bundle.section, "1")
    await seed.question_asset(question, role="option", option_key="A")
    second = await seed.question_asset(question, role="option", option_key="B")

    await seed.session.execute(
        update(QuestionAsset).where(QuestionAsset.id == second.id).values(option_key=None)
    )
    await seed.session.flush()

    stored = (
        await seed.session.execute(
            text("SELECT option_key FROM question_assets WHERE id = :id"), {"id": second.id}
        )
    ).scalar_one()
    assert stored is None
