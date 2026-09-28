"""错题本 / 自主练习 api 测试共用的种子数据（docs/plan/13 Task 8）。

``seed_practice_pool`` 在 ``seeded_teacher.home_tenant`` 里种一个「练习可见集合」+ 一圈**必须永远出不来**的题
（R14 的每一个条件各违反一次），外加另一租户的一道校本题：

- 可见（``valid``）：校本库、有标准答案、单选 / 多选 / 填空、已入库（题 ``approved`` + 文档 ``complete``）、
  不是合并组的非主版本。数学七年级文档 6 道（单选 2、多选 2、填空 2），物理高一文档 1 道单选。
- 不可见（``invalid``）：校本库无答案的单选、答案只有空白的单选（``answer_status = present`` 但答案 trim 后
  为空）、校本库解答题、另一位教师的私人题、另一租户的校本题、待审核（``pending``）的题、所在文档还没入库的题、
  合并组里的非主版本。

所有题都打上「函数」标签（按知识点出题时不可见的题也会命中标签，只能靠 R14 的条件挡住），填空题另有「方程」。
解析里的 ``ANALYSIS_MARKER`` 标记用来对整个响应体做字符串断言。
"""

from __future__ import annotations

from typing import NamedTuple
from uuid import UUID, uuid4

from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from jianti_adapters.db.enums import (
    AnswerStatus,
    AssetKind,
    AssetRole,
    DocumentStatus,
    MembershipRole,
    MembershipStatus,
    QuestionStatus,
    QuestionType,
    QuestionVisibility,
    UserPool,
    UserStatus,
)
from jianti_adapters.db.models.bank import Question, QuestionAsset, QuestionMergeGroup, QuestionTag, Tag
from jianti_adapters.db.models.identity import TenantMember, User
from jianti_adapters.db.models.ingestion import Document, DocumentSection
from tests.api.conftest import MintTokenFn, SeededTeacher

#: 解析里的标记：出题 / 错题本以外的任何学生响应都不许出现。
ANALYSIS_MARKER = "解析-SECRET-ANALYSIS"
_BBOX = {"x": 0.0, "y": 0.0, "width": 1.0, "height": 1.0}


class PracticePool(NamedTuple):
    single: Question
    single_b: Question
    multiple: Question
    multiple_b: Question
    fill: Question
    fill_b: Question
    physics: Question
    missing: Question
    blank_answer: Question
    solve: Question
    private: Question
    other_tenant: Question
    pending: Question
    unfinished_document: Question
    merged_member: Question
    #: ``single`` 的答案图 key（学生出题视图里不许出现）。
    answer_asset_key: str
    question_asset_key: str

    @property
    def valid(self) -> frozenset[UUID]:
        return frozenset(
            q.id
            for q in (
                self.single,
                self.single_b,
                self.multiple,
                self.multiple_b,
                self.fill,
                self.fill_b,
                self.physics,
            )
        )

    @property
    def invalid(self) -> frozenset[UUID]:
        return frozenset(
            q.id
            for q in (
                self.missing,
                self.blank_answer,
                self.solve,
                self.private,
                self.other_tenant,
                self.pending,
                self.unfinished_document,
                self.merged_member,
            )
        )


async def seed_practice_pool(
    session_factory: async_sessionmaker[AsyncSession],
    seeded_teacher: SeededTeacher,
    second_teacher: User,
) -> PracticePool:
    home = seeded_teacher.home_tenant.id
    other = seeded_teacher.other_tenant.id
    async with session_factory() as session:
        math = Document(
            tenant_id=home,
            name="七年级数学",
            mime_type="application/pdf",
            page_count=1,
            status=DocumentStatus.COMPLETE,
            subject="数学",
            grade="七年级",
            created_by=seeded_teacher.user.id,
        )
        physics = Document(
            tenant_id=home,
            name="高一物理",
            mime_type="application/pdf",
            page_count=1,
            status=DocumentStatus.COMPLETE,
            subject="物理",
            grade="高一",
            created_by=seeded_teacher.user.id,
        )
        private = Document(
            tenant_id=home,
            name="教师二的私人卷",
            mime_type="application/pdf",
            page_count=1,
            status=DocumentStatus.COMPLETE,
            subject="数学",
            grade="七年级",
            created_by=second_teacher.id,
        )
        unfinished = Document(
            tenant_id=home,
            name="还在审核的卷",
            mime_type="application/pdf",
            page_count=1,
            status=DocumentStatus.REVIEWING,
            subject="数学",
            grade="七年级",
            created_by=seeded_teacher.user.id,
        )
        foreign = Document(
            tenant_id=other,
            name="他校卷",
            mime_type="application/pdf",
            page_count=1,
            status=DocumentStatus.COMPLETE,
            subject="数学",
            grade="七年级",
        )
        documents = [math, physics, private, unfinished, foreign]
        session.add_all(documents)
        await session.flush()
        sections = {
            doc.id: DocumentSection(tenant_id=doc.tenant_id, document_id=doc.id, ordinal=1, label="一")
            for doc in documents
        }
        session.add_all(sections.values())
        await session.flush()

        def question(
            doc: Document,
            number: str,
            qtype: QuestionType,
            answer: str,
            *,
            visibility: QuestionVisibility = QuestionVisibility.SCHOOL,
            answer_status: AnswerStatus = AnswerStatus.PRESENT,
            status: QuestionStatus = QuestionStatus.APPROVED,
        ) -> Question:
            options = (
                [{"key": key, "content": f"选项{key}"} for key in "ABCD"]
                if qtype in (QuestionType.SINGLE, QuestionType.MULTIPLE)
                else None
            )
            return Question(
                tenant_id=doc.tenant_id,
                document_id=doc.id,
                section_id=sections[doc.id].id,
                number=number,
                type=qtype,
                stem=f"{doc.name} 第 {number} 题",
                options=options,
                answer=answer,
                analysis=f"{ANALYSIS_MARKER}-{doc.name}-{number}",
                answer_status=answer_status,
                page_number=1,
                bbox=_BBOX,
                status=status,
                visibility=visibility,
            )

        pool = {
            "single": question(math, "1", QuestionType.SINGLE, "A"),
            "single_b": question(math, "2", QuestionType.SINGLE, "B"),
            "multiple": question(math, "3", QuestionType.MULTIPLE, "A,C"),
            "multiple_b": question(math, "4", QuestionType.MULTIPLE, "BD"),
            "fill": question(math, "5", QuestionType.FILL, "3"),
            "fill_b": question(math, "6", QuestionType.FILL, "x=2"),
            "physics": question(physics, "1", QuestionType.SINGLE, "C"),
            "missing": question(math, "7", QuestionType.SINGLE, "", answer_status=AnswerStatus.MISSING),
            "blank_answer": question(math, "11", QuestionType.SINGLE, "   "),
            "solve": question(math, "8", QuestionType.ANSWER, "略"),
            "private": question(
                private, "1", QuestionType.SINGLE, "A", visibility=QuestionVisibility.PRIVATE
            ),
            "other_tenant": question(foreign, "1", QuestionType.SINGLE, "A"),
            "pending": question(math, "9", QuestionType.SINGLE, "A", status=QuestionStatus.PENDING),
            "unfinished_document": question(unfinished, "1", QuestionType.SINGLE, "A"),
            "merged_member": question(math, "10", QuestionType.SINGLE, "A"),
        }
        session.add_all(pool.values())
        await session.flush()

        # 合并组：主版本是 single，merged_member 是同组的另一版本——题库只显示主版本那一张卡。
        group = QuestionMergeGroup(
            tenant_id=home,
            owner_id=seeded_teacher.user.id,
            fingerprint=uuid4().hex,
            main_question_id=pool["single"].id,
        )
        session.add(group)
        await session.flush()
        pool["single"].merge_group_id = group.id
        pool["merged_member"].merge_group_id = group.id

        question_asset_id, answer_asset_id = uuid4(), uuid4()
        single = pool["single"]
        question_asset_key = f"documents/{math.id}/crops/{single.id}/{question_asset_id}.jpg"
        answer_asset_key = f"documents/{math.id}/crops/{single.id}/{answer_asset_id}.jpg"
        session.add_all(
            [
                QuestionAsset(
                    id=question_asset_id,
                    tenant_id=home,
                    question_id=single.id,
                    kind=AssetKind.FIGURE,
                    role=AssetRole.QUESTION,
                    label="题图",
                    crop_key=question_asset_key,
                    native_width=800,
                    native_height=600,
                    bbox=_BBOX,
                    position=0,
                ),
                QuestionAsset(
                    id=answer_asset_id,
                    tenant_id=home,
                    question_id=single.id,
                    kind=AssetKind.FIGURE,
                    role=AssetRole.ANSWER,
                    label="答案图",
                    crop_key=answer_asset_key,
                    native_width=400,
                    native_height=300,
                    bbox=_BBOX,
                    position=1,
                ),
            ]
        )

        function_home = Tag(tenant_id=home, name="函数")
        equation_home = Tag(tenant_id=home, name="方程")
        function_other = Tag(tenant_id=other, name="函数")
        session.add_all([function_home, equation_home, function_other])
        await session.flush()
        links: list[QuestionTag] = []
        for key, q in pool.items():
            tag = function_other if q.tenant_id == other else function_home
            links.append(QuestionTag(tenant_id=q.tenant_id, question_id=q.id, tag_id=tag.id))
            if key in ("fill", "fill_b"):
                links.append(QuestionTag(tenant_id=home, question_id=q.id, tag_id=equation_home.id))
        session.add_all(links)
        await session.commit()
        return PracticePool(**pool, answer_asset_key=answer_asset_key, question_asset_key=question_asset_key)


async def seed_unlinked_student_token(
    session_factory: async_sessionmaker[AsyncSession], seeded_teacher: SeededTeacher, mint_token: MintTokenFn
) -> str:
    """本租户 ``role = student`` 的成员，但没有关联任何 ``students`` 行（R17：列表返回空、单个资源 404）。"""
    async with session_factory() as session:
        user = User(
            casdoor_id="u-student-unlinked",
            email="unlinked@example.com",
            display_name="未关联学生",
            pool=UserPool.BIZ,
            status=UserStatus.ACTIVE,
        )
        session.add(user)
        await session.flush()
        session.add(
            TenantMember(
                tenant_id=seeded_teacher.home_tenant.id,
                user_id=user.id,
                role=MembershipRole.STUDENT,
                status=MembershipStatus.ACTIVE,
            )
        )
        await session.commit()
    return mint_token(sub="u-student-unlinked")
