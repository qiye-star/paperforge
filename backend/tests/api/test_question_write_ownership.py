"""同校共享题只读（终审 I2）：``visibility=school`` 让同校老师看得到、能组卷，但只有有效创建者能改。

非创建者的编辑 / 状态 / 标签 / 题图（加、改、删）/ 框选 / 合并组操作 / 批量编辑 / 批量移动一律与
「不存在」同响应（404）；创建者本人照常。删题图还要挡住「别人的私人题」——之前只按租户校验。
"""

from __future__ import annotations

from uuid import UUID

from httpx import AsyncClient
from sqlalchemy import select

from jianti_adapters.db.enums import QuestionVisibility
from jianti_adapters.db.models.bank import Question, QuestionAsset
from tests.api.conftest import MintTokenFn
from tests.api.test_question_visibility import (
    BBOX,
    SessionFactory,
    VisEnv,
    _set_visibility,
)
from tests.api.test_question_visibility import vis_env as _vis_env_fixture

vis_env = _vis_env_fixture  # pytest fixture 按名注入（参数名 ``vis_env``）


def _auth(token: str) -> dict[str, str]:
    return {"Authorization": f"Bearer {token}"}


async def _asset_id(session_factory: SessionFactory, question_id: UUID) -> UUID:
    async with session_factory() as session:
        return (
            await session.execute(select(QuestionAsset.id).where(QuestionAsset.question_id == question_id))
        ).scalar_one()


async def test_colleague_cannot_edit_a_school_shared_question(
    client: AsyncClient,
    mint_token: MintTokenFn,
    vis_env: VisEnv,
    session_factory: SessionFactory,
) -> None:
    await _set_visibility(session_factory, vis_env.a_private, QuestionVisibility.SCHOOL)
    token_a = _auth(mint_token(sub=vis_env.teacher_a))
    token_b = _auth(mint_token(sub=vis_env.teacher_b))
    qid = vis_env.a_private
    asset_id = await _asset_id(session_factory, qid)

    # 看得到。
    assert (await client.get(f"/questions/{qid}", headers=token_b)).status_code == 200

    # 改不了。
    denied = [
        await client.patch(f"/questions/{qid}", json={"stem": "B 改的"}, headers=token_b),
        await client.patch(f"/questions/{qid}", json={"status": "pending"}, headers=token_b),
        await client.put(f"/questions/{qid}/tags", json={"names": ["B 的标签"]}, headers=token_b),
        await client.put(f"/questions/{qid}/regions", json={"regions": []}, headers=token_b),
        await client.post(f"/questions/{qid}/merge/opt-out", headers=token_b),
        await client.post(
            f"/questions/{qid}/assets",
            json={"pageId": str(qid), "bbox": BBOX, "role": "question"},
            headers=token_b,
        ),
        await client.patch(f"/questions/{qid}/assets/{asset_id}", json={"label": "B"}, headers=token_b),
        await client.delete(f"/questions/{qid}/assets/{asset_id}", headers=token_b),
        await client.post(
            "/questions/batch-update",
            json={"updates": [{"questionId": str(qid), "stem": "B 改的"}]},
            headers=token_b,
        ),
        await client.post(
            "/questions/batch-move", json={"ids": [str(qid)], "folderId": None}, headers=token_b
        ),
    ]
    for response in denied:
        assert response.status_code == 404, (response.request.method, response.request.url, response.text)
        assert response.json()["code"] == "not_found"

    async with session_factory() as session:
        row = await session.get(Question, qid)
        assert row is not None
        assert (row.stem, row.status.value) == ("A 的卷 第 1 题", "approved")
        assert await session.get(QuestionAsset, asset_id) is not None

    # 创建者本人照常。
    ok = await client.patch(f"/questions/{qid}", json={"stem": "A 改的"}, headers=token_a)
    assert ok.status_code == 200, ok.text
    assert (
        await client.put(f"/questions/{qid}/tags", json={"names": ["A"]}, headers=token_a)
    ).status_code == 200
    # 题图列表对同校老师仍可读（只读路径不收紧）。
    assert (await client.get(f"/questions/{qid}/assets", headers=token_b)).status_code == 200


async def test_colleague_cannot_delete_an_asset_of_a_private_question(
    client: AsyncClient,
    mint_token: MintTokenFn,
    vis_env: VisEnv,
    session_factory: SessionFactory,
) -> None:
    qid = vis_env.a_private
    asset_id = await _asset_id(session_factory, qid)
    response = await client.delete(
        f"/questions/{qid}/assets/{asset_id}", headers=_auth(mint_token(sub=vis_env.teacher_b))
    )
    assert response.status_code == 404, response.text
    async with session_factory() as session:
        assert await session.get(QuestionAsset, asset_id) is not None

    ok = await client.delete(
        f"/questions/{qid}/assets/{asset_id}", headers=_auth(mint_token(sub=vis_env.teacher_a))
    )
    assert ok.status_code == 204, ok.text
