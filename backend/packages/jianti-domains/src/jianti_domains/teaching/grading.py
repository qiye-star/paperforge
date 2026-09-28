"""单题自动给分与逐题编排（docs/plan/13 R7/R9/R10/R11）。纯逻辑，IO 全部经注入的 Port。

``grade_one`` 是一次模型调用 + 一次输出校验；``run_grading`` 把一次批改运行拆成逐题的
``grade_one → persist_item``，全部批完再 ``finalize``。这里**不做**重试、退避、租约与熔断——那些是
T6c worker（``tasks/grading.py`` + ``queue/grading_maintenance.py``）的事：任何异常（模型错误、
``GradingOutputInvalidError``、租约丢失）都原样上抛，由 worker 按 ``JiantiError.retryable`` 决定退避还是失败。

## 为什么逐题落库，而不是整份一次提交

与 08 识题「整卷一个事务」相反，这是刻意的（R7）：批改的每一题是独立的一次模型调用，彼此没有上下文依赖。
第 2 题超时不该让第 1 题已经花掉的 token 白费——重试时 ``load_items`` 只返回还没出结果的题，已落库的题不再调用
模型。代价是一份提交可能出现「部分题已有自动给分」的中间态，但提交状态在 ``finalize`` 之前一直是
``ai_grading``，教师侧与学生侧都不会把它当成批完了（R3）。
"""

from __future__ import annotations

from collections.abc import Sequence
from dataclasses import dataclass
from decimal import Decimal
from typing import Final, Protocol
from uuid import UUID

from jianti_domains.model_calls import (
    ModelCallRequest,
    ResolvedModelProfile,
    UsageContext,
    UsagePurpose,
)
from jianti_domains.ports import ModelPort
from jianti_domains.teaching.grading_prompts import (
    GRADER_SYSTEM,
    GradeItem,
    grading_images,
    grading_prompt,
)
from jianti_domains.teaching.grading_rules import ParsedGrade, parse_grade

#: 一次批改运行最多尝试几次（含第一次）；判定与退避在 T6c 的 ``record_grading_failure``。
GRADING_MAX_ATTEMPTS: Final = 5
#: 置信度 **<** 0.7 在批改台高亮（全局约束，决策 46 的红圈）。
LOW_CONFIDENCE_THRESHOLD: Final = Decimal("0.7")
#: 幂等键后缀：一份提交一条运行，「重新自动给分」复用同一行、不换键（R7）。改提示词或校验协议时升版本。
GRADING_IDEMPOTENCY_SUFFIX: Final = "grade-v1"

#: R10：评分要可复现，温度 0；输出只是一个小 JSON 对象，2000 足够且能兜住跑偏的长输出。
GRADING_TEMPERATURE: Final = 0.0
GRADING_MAX_OUTPUT_TOKENS: Final = 2000


def grading_idempotency_key(submission_id: UUID) -> str:
    return f"{submission_id}:{GRADING_IDEMPOTENCY_SUFFIX}"


@dataclass(frozen=True, slots=True)
class GradeOutcome:
    """一题的自动给分结果。``raw_text`` 进 ``grading_runs.result_json`` 的逐题汇总，供事后排查；
    ``model`` 是网关实际应答的模型名（``ModelCallResult.model``），``provider`` 是协议名——与 08
    ``extraction_runs.provider = str(profile.protocol)`` 同一口径。
    """

    parsed: ParsedGrade
    raw_text: str
    model: str
    provider: str


async def grade_one(*, model: ModelPort, profile: ResolvedModelProfile, item: GradeItem) -> GradeOutcome:
    """一题一次调用。``page_count=0``：批改不按页计，配额只有 token 上限生效（R24）。"""
    result = await model.complete(
        ModelCallRequest(
            profile=profile,
            system=GRADER_SYSTEM,
            text=grading_prompt(item),
            meter=UsageContext(purpose=UsagePurpose.SUBMISSION_GRADING, page_count=0),
            images=grading_images(item),
            json_mode=True,
            temperature=GRADING_TEMPERATURE,
            max_output_tokens=GRADING_MAX_OUTPUT_TOKENS,
        )
    )
    parsed = parse_grade(result.text, max_score=item.max_score, has_standard_answer=item.has_standard_answer)
    return GradeOutcome(
        parsed=parsed, raw_text=result.text, model=result.model, provider=str(profile.protocol)
    )


class GradingRepositoryPort(Protocol):
    """由 ``jianti_adapters.teaching.grading_repository.SqlGradingRepository`` 实现（T6c）。"""

    async def load_items(self, run_id: UUID) -> Sequence[GradeItem]:
        """只取还没出结果、需要自动给分的题（R11），图片已读好。重试时已有 ``ai_*`` 的题不在其中。"""
        ...

    async def persist_item(self, run_id: UUID, item: GradeItem, outcome: GradeOutcome) -> None:
        """先断言租约，再写 ``submission_scores``。

        R2：``ai_*`` + ``score = ai_score``、``graded_by = ai``、未确认。
        """
        ...

    async def finalize(self, run_id: UUID) -> None:
        """运行 ``complete``、提交转 ``ai_graded``、重算总分。"""
        ...


async def run_grading(
    *, repo: GradingRepositoryPort, model: ModelPort, profile: ResolvedModelProfile, run_id: UUID
) -> int:
    """逐题 ``grade_one → persist_item``，全部成功后 ``finalize``；返回本次批了几题。

    异常原样上抛、不吞不包：已落库的题保留（逐题落库的意义），``finalize`` 不执行，提交停在 ``ai_grading``
    等 worker 重试或判失败（R20）。没有待批的题（上次已全部落库、只是 ``finalize`` 前被中断）
    也照样 ``finalize``。
    """
    items = await repo.load_items(run_id)
    for item in items:
        outcome = await grade_one(model=model, profile=profile, item=item)
        await repo.persist_item(run_id, item, outcome)
    await repo.finalize(run_id)
    return len(items)
