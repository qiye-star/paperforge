"""``jianti_core.errors`` —— 错误码目录：文档 §1.4 的 14 条对照表全覆盖 + 类目一致性。

做法照 ``test_policy.py`` 镜像权限矩阵的模式：docs/rebuild/06 §1.4 的表被当作字面量 dict
贴进来（``_DOC_CODE_TABLE``），测试逐条比对 code/status 是否落在正确的类上——代码改了
文档没改、或反过来，测试都会红。

第二部分是对整个异常体系的结构性断言（唯一 code、每个子类都覆盖了 default_message 作为
RFC7807 的 title、status 是合法 HTTP 状态码），走 ``JiantiError.__subclasses__()`` 递归，
不需要手动维护类清单。
"""

from __future__ import annotations

import pytest

import jianti_core.errors as errors_module
from jianti_core.errors import JiantiError

# docs/rebuild/06 §1.4「旧错误码对照表」，14 行逐条落实。
# 更新顺序：先改文档 → 再改这里 → 最后改 errors.py。
_DOC_CODE_TABLE: dict[str, tuple[type[JiantiError], int]] = {
    "not_found": (errors_module.NotFoundError, 404),
    "review_not_ready": (errors_module.ReviewNotReadyError, 409),
    "duplicate_question_number": (errors_module.DuplicateQuestionNumberError, 409),
    "worker_required": (errors_module.WorkerRequiredError, 409),
    "lease_lost": (errors_module.LeaseLostError, 409),
    "page_content_locked": (errors_module.PageContentLockedError, 409),
    "assignment_closed": (errors_module.AssignmentClosedError, 409),
    "payload_too_large": (errors_module.PayloadTooLargeError, 413),
    "model_timeout": (errors_module.ModelTimeoutError, 504),
    "model_rate_limited": (errors_module.ModelRateLimitedError, 429),
    "model_error": (errors_module.ModelError, 502),
    "export_busy": (errors_module.ExportBusyError, 429),
    "source_changed": (errors_module.SourceChangedError, 409),
    "idempotency_conflict": (errors_module.IdempotencyConflictError, 409),
}


@pytest.mark.parametrize(("code", "expected"), _DOC_CODE_TABLE.items(), ids=list(_DOC_CODE_TABLE))
def test_doc_error_code_maps_to_expected_class_and_status(
    code: str, expected: tuple[type[JiantiError], int]
) -> None:
    cls, status = expected
    assert cls.code == code
    assert cls.status == status


def test_all_14_doc_codes_are_covered() -> None:
    assert len(_DOC_CODE_TABLE) == 14


# docs/plan/13 §4.3：13 阶段（学生端·作业闭环）新增的 8 个错误码——code / status / retryable 照抄冻结接口。
_STAGE13_CODE_TABLE: dict[str, tuple[type[JiantiError], int, bool]] = {
    "assignment_past_due": (errors_module.AssignmentPastDueError, 409, False),
    "assignment_missing_answers": (errors_module.AssignmentMissingAnswersError, 409, False),
    "answer_image_limit": (errors_module.AnswerImageLimitError, 422, False),
    "student_not_linked": (errors_module.StudentNotLinkedError, 404, False),
    "retry_unavailable": (errors_module.RetryUnavailableError, 409, False),
    "assignment_code_invalid": (errors_module.AssignmentCodeInvalidError, 404, False),
    "student_account_linked": (errors_module.StudentAccountLinkedError, 409, False),
    "practice_no_questions": (errors_module.PracticeNoQuestionsError, 422, False),
    "grading_output_invalid": (errors_module.GradingOutputInvalidError, 502, True),
    "assignment_code_exhausted": (errors_module.AssignmentCodeExhaustedError, 503, True),
}


@pytest.mark.parametrize(
    ("code", "expected"), _STAGE13_CODE_TABLE.items(), ids=list(_STAGE13_CODE_TABLE)
)
def test_stage13_error_code_maps_to_expected_class_status_and_retryable(
    code: str, expected: tuple[type[JiantiError], int, bool]
) -> None:
    cls, status, retryable = expected
    assert cls.code == code
    assert cls.status == status
    assert cls.retryable is retryable


# docs/plan/14 R2：阶段 14 A2 新增的两个停用强制错误码。
_STAGE14_CODE_TABLE: dict[str, tuple[type[JiantiError], int]] = {
    "account_disabled": (errors_module.AccountDisabledError, 403),
    "tenant_disabled": (errors_module.TenantDisabledError, 403),
}


@pytest.mark.parametrize(("code", "expected"), _STAGE14_CODE_TABLE.items(), ids=list(_STAGE14_CODE_TABLE))
def test_stage14_error_code_maps_to_expected_class_and_status(
    code: str, expected: tuple[type[JiantiError], int]
) -> None:
    cls, status = expected
    assert cls.code == code
    assert cls.status == status
    assert cls.retryable is False


# docs/plan/14 A4：Casdoor 管理端口与邀请新增的错误码。
_STAGE14_A4_CODE_TABLE: dict[str, tuple[type[JiantiError], int, bool]] = {
    "casdoor_admin_unavailable": (errors_module.CasdoorAdminUnavailableError, 503, False),
    "casdoor_admin_failed": (errors_module.CasdoorAdminError, 502, False),
    "invitation_not_found": (errors_module.InvitationNotFoundError, 404, False),
    "invitation_expired": (errors_module.InvitationExpiredError, 409, False),
    "invitation_exists": (errors_module.InvitationExistsError, 409, False),
    "invitation_not_pending": (errors_module.InvitationNotPendingError, 409, False),
}


@pytest.mark.parametrize(
    ("code", "expected"), _STAGE14_A4_CODE_TABLE.items(), ids=list(_STAGE14_A4_CODE_TABLE)
)
def test_stage14_a4_error_code_maps_to_expected_class_status_and_retryable(
    code: str, expected: tuple[type[JiantiError], int, bool]
) -> None:
    cls, status, retryable = expected
    assert (cls.code, cls.status, cls.retryable) == (code, status, retryable)


# docs/plan/14 B1：租户生命周期错误码。
_STAGE14_B1_CODE_TABLE: dict[str, tuple[type[JiantiError], int]] = {
    "tenant_name_mismatch": (errors_module.TenantNameMismatchError, 422),
    "tenant_deleted": (errors_module.TenantDeletedError, 409),
    "tenant_not_deleted": (errors_module.TenantNotDeletedError, 409),
    "tenant_restore_window_passed": (errors_module.TenantRestoreWindowPassedError, 409),
}


@pytest.mark.parametrize(
    ("code", "expected"), _STAGE14_B1_CODE_TABLE.items(), ids=list(_STAGE14_B1_CODE_TABLE)
)
def test_stage14_b1_error_code_maps_to_expected_class_and_status(
    code: str, expected: tuple[type[JiantiError], int]
) -> None:
    cls, status = expected
    assert (cls.code, cls.status, cls.retryable) == (code, status, False)


def test_assignment_missing_answers_carries_count_in_extra() -> None:
    """``extra.missingAnswerCount`` 是布置确认框的数据来源（响应层把键转成 camelCase）。"""
    exc = errors_module.AssignmentMissingAnswersError(missing_answer_count=2)
    assert exc.extra == {"missing_answer_count": 2}


def test_student_not_linked_is_a_not_found() -> None:
    """学生端「还没关联学生档案」对单个资源就是 404——前端按 code 区分提示，状态码与越权同一档。"""
    assert issubclass(errors_module.StudentNotLinkedError, errors_module.NotFoundError)


def test_model_error_family_is_retryable() -> None:
    assert errors_module.ModelError.retryable is True
    assert errors_module.ModelTimeoutError.retryable is True
    assert errors_module.ModelRateLimitedError.retryable is True


def test_export_busy_has_a_retry_after_hint() -> None:
    assert errors_module.ExportBusyError.retry_after_seconds == 5
    assert errors_module.ExportBusyError.retryable is True


def test_export_busy_is_not_a_quota_exceeded_subclass() -> None:
    """并发上限不是配额——混进 QuotaExceededError 会让前端把「过几秒再试」和「配额用完了」

    误判成同一种情况。
    """
    assert not issubclass(errors_module.ExportBusyError, errors_module.QuotaExceededError)


def _all_subclasses(cls: type[JiantiError]) -> set[type[JiantiError]]:
    seen: set[type[JiantiError]] = set()
    stack = list(cls.__subclasses__())
    while stack:
        current = stack.pop()
        if current not in seen:
            seen.add(current)
            stack.extend(current.__subclasses__())
    return seen


def test_every_error_code_is_globally_unique() -> None:
    classes = _all_subclasses(JiantiError) | {JiantiError}
    codes = [c.code for c in classes]
    duplicates = {code for code in codes if codes.count(code) > 1}
    assert not duplicates, f"重复的错误码: {duplicates}"


def test_every_subclass_overrides_default_message() -> None:
    """继承基类「服务器内部错误」文案就是 bug——每个 code 都要有自己稳定的 RFC7807 title。"""
    for cls in _all_subclasses(JiantiError):
        assert cls.default_message != JiantiError.default_message, (
            f"{cls.__name__} 没有覆盖 default_message"
        )


def test_every_status_is_a_plausible_http_status() -> None:
    for cls in _all_subclasses(JiantiError) | {JiantiError}:
        assert 100 <= cls.status < 600, f"{cls.__name__}.status = {cls.status}"


def test_bare_raise_falls_back_to_default_message() -> None:
    exc = errors_module.NotFoundError()
    assert exc.message == exc.default_message


def test_explicit_message_overrides_default() -> None:
    exc = errors_module.NotFoundError("找不到这份试卷")
    assert exc.message == "找不到这份试卷"
    assert exc.message != exc.default_message


def test_extra_kwargs_are_captured_verbatim() -> None:
    exc = errors_module.ReviewNotReadyError("缺页", missing_page_numbers=[3, 7])
    assert exc.extra == {"missing_page_numbers": [3, 7]}


def test_not_implemented_yet_carries_stage_in_extra() -> None:
    exc = errors_module.NotImplementedYetError(stage="11")
    assert exc.extra == {"stage": "11"}
    assert exc.status == 501
    assert exc.code == "not_implemented"


def test_thinking_mode_incompatible_is_not_retryable() -> None:
    """唯一一个 retryable=True 会造成生产事故的成员——识题队列会在一个永远不可能成功

    的模型上烧完 8 次重试尝试才放弃。这条不兼容是配置问题，不是网络抖动。
    """
    assert errors_module.ThinkingModeIncompatibleError.retryable is False
    assert errors_module.ThinkingModeIncompatibleError.status == 422


def test_no_dynamic_provider_http_status_codes() -> None:
    """锁住 07 阶段的一个决定：杀掉旧系统 ``provider_http_{status}`` 那种动态 code，

    映射到固定 code 集合（``model_auth_failed``/``model_request_rejected``/
    ``model_rate_limited``/``model_error``/``model_timeout``）。前端只认 code，一个随
    上游状态码变化的动态 code 前端永远接不完；上游状态码改放 ``extra.providerStatus``。
    """
    classes = _all_subclasses(JiantiError) | {JiantiError}
    assert not any(c.code.startswith("provider_http_") for c in classes)


def test_model_rate_limited_retry_after_is_an_instance_attribute() -> None:
    """基类 ``retry_after_seconds`` 是类属性，``ModelRateLimitedError`` 必须能按次覆盖——

    上游的 ``Retry-After`` 每次都不一样，不像 ``ExportBusyError`` 固定 5 秒。
    """
    exc = errors_module.ModelRateLimitedError("限流", retry_after_seconds=30)
    assert exc.retry_after_seconds == 30
    # 不传时落回类属性（默认 None），且不会静默塞进 extra。
    bare = errors_module.ModelRateLimitedError()
    assert bare.retry_after_seconds is None
    assert bare.extra == {}


def test_stage14_c3_question_not_in_bank_is_422() -> None:
    cls = errors_module.QuestionNotInBankError
    assert (cls.code, cls.status, cls.retryable) == ("question_not_in_bank", 422, False)


def test_stage14_d1_adopt_asset_missing_is_409() -> None:
    cls = errors_module.AdoptAssetMissingError
    assert (cls.code, cls.status, cls.retryable) == ("adopt_asset_missing", 409, False)
