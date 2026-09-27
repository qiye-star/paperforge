"""OpenAPI 契约的结构性断言：operationId 形状/唯一性、响应 schema 是具名 $ref、路径不带

``/api`` 前缀。**全部断言 ``app.openapi()`` 的输出，不遍历 ``app.routes``**——FastAPI 0.141
的 ``include_router`` 不再把路由摊平进 ``app.routes``（改插入私有 ``_IncludedRouter``），
遍历 ``app.routes`` 只能看到最外层的两三条，会漏掉全部通过 router 注册的端点。
"""

from __future__ import annotations

import re
from typing import Any

import pytest

from jianti_api.main import app

#: SSE 端点的成功响应天然没有一个具名 JSON schema（它是 text/event-stream），
#: 不受"每个 2xx 都是具名 $ref"这条规则约束。08 阶段新增两个：``streamDocumentEvents``
#: （单文档识题进度）与 ``streamQueueEvents``（租户队列总览），见
#: ``jianti_api/routers/documents.py``/``queue.py``。
_SSE_OPERATIONS = frozenset({"streamHealth", "streamDocumentEvents", "streamQueueEvents"})

_OPERATION_ID_PATTERN = re.compile(r"^[a-z][A-Za-z0-9]*$")


@pytest.fixture(scope="module")
def schema() -> dict[str, Any]:
    return app.openapi()


def _iter_operations(schema: dict[str, Any]) -> list[tuple[str, str, dict[str, Any]]]:
    """[(path, method, operation_dict), ...]，按 path 再按 method 遍历一遍所有操作。"""
    operations: list[tuple[str, str, dict[str, Any]]] = []
    for path, methods in schema["paths"].items():
        for method, operation in methods.items():
            if method not in {"get", "post", "put", "patch", "delete"}:
                continue
            operations.append((path, method, operation))
    return operations


def test_openapi_can_be_generated_without_raising(schema: dict[str, Any]) -> None:
    assert schema["paths"]


def test_no_route_path_starts_with_api(schema: dict[str, Any]) -> None:
    """main.py 的硬规则：root_path="/api" 会把 /api 前缀剥掉，路由自己再带这个前缀就不可达。"""
    offending = [path for path in schema["paths"] if path.startswith("/api")]
    assert not offending, f"以 /api 开头的路径（会变得不可达）: {offending}"


def test_every_operation_has_an_operation_id(schema: dict[str, Any]) -> None:
    missing = [
        f"{method.upper()} {path}" for path, method, op in _iter_operations(schema) if "operationId" not in op
    ]
    assert not missing, f"缺少 operationId: {missing}"


def test_every_operation_id_matches_camel_case_pattern(schema: dict[str, Any]) -> None:
    """同时抓住"完全没写"（FastAPI 自动生成的默认值带下划线，比如 healthz_healthz_get）

    和"写了但不是 camelCase"两种情况——这条正则版本无关，不依赖具体某个自动生成的字符串。
    """
    offenders = [
        (path, method, op["operationId"])
        for path, method, op in _iter_operations(schema)
        if not _OPERATION_ID_PATTERN.match(op.get("operationId", ""))
    ]
    assert not offenders, f"operationId 不是 camelCase: {offenders}"


def test_operation_ids_are_globally_unique(schema: dict[str, Any]) -> None:
    ids = [op["operationId"] for _, _, op in _iter_operations(schema) if "operationId" in op]
    duplicates = {opid for opid in ids if ids.count(opid) > 1}
    assert not duplicates, f"重复的 operationId: {duplicates}"


def _is_named_schema(node: dict[str, Any]) -> bool:
    """具名引用本身，或者"数组，且元素是具名引用"（``list[QuestionOut]`` 这种响应模型，

    数组本身不是 $ref，但每个元素是——openapi-typescript 照样能从 ``items.$ref`` 生成
    正确的元素类型，不需要额外放宽）。
    """
    if "$ref" in node:
        return True
    return node.get("type") == "array" and "$ref" in node.get("items", {})


def test_every_success_response_has_a_named_schema_ref(schema: dict[str, Any]) -> None:
    """200/201 的响应体必须是具名 ``$ref``（或元素具名的数组），不能是内联 schema——

    ``/healthz`` 改造前就是反例（``additionalProperties`` 内联 schema，openapi-typescript
    会生成没有字段信息的垃圾类型）。204 天生没有 body，跳过。
    """
    offenders: list[str] = []
    for path, method, op in _iter_operations(schema):
        operation_id = op.get("operationId", f"{method.upper()} {path}")
        if operation_id in _SSE_OPERATIONS:
            continue
        for status, response in op.get("responses", {}).items():
            if not status.startswith("2") or status == "204":
                continue
            json_content = response.get("content", {}).get("application/json")
            if json_content is None or not _is_named_schema(json_content.get("schema", {})):
                offenders.append(f"{operation_id} {status}")
    assert not offenders, f"响应 schema 不是具名 $ref: {offenders}"


def test_sse_operation_declares_text_event_stream(schema: dict[str, Any]) -> None:
    stream_op = schema["paths"]["/healthz/stream"]["get"]
    assert "text/event-stream" in stream_op["responses"]["200"]["content"]


@pytest.mark.parametrize(
    "operation_id",
    [
        "getBankOverview",
        "getDocumentReview",
        "getPaperLibrary",
        "listApprovedQuestions",
        "getPaperPrintData",
        "getTenantSettings",
        "getPaper",
        "deleteDocument",
        "batchDeleteQuestions",
    ],
)
def test_all_9_contract_stub_operations_are_in_openapi(schema: dict[str, Any], operation_id: str) -> None:
    """docs/rebuild/06 §五的 7 个复合读端点 + 2 个 DELETE→POST 改造，本阶段只定契约。"""
    ids = {op["operationId"] for _, _, op in _iter_operations(schema) if "operationId" in op}
    assert operation_id in ids


@pytest.mark.parametrize(
    "operation_id",
    ["createPaper", "savePaper", "updatePaperMeta", "deletePaper", "copyPaper"],
)
def test_stage_12_paper_operations_are_in_openapi(schema: dict[str, Any], operation_id: str) -> None:
    """docs/plan/12 §4.1：试卷读写的五个新端点（Task 2）。"""
    ids = {op["operationId"] for _, _, op in _iter_operations(schema) if "operationId" in op}
    assert operation_id in ids


def test_paper_routes_declare_literal_paths_before_parameter_paths() -> None:
    """``/papers`` 系列的字面量路径（``/papers``、以后的 ``/papers/smart-fill``）必须早于

    ``/papers/{paper_id}``。
    """
    from jianti_api.routers.papers import router

    paths = [getattr(route, "path", "") for route in router.routes]
    first_param = next(i for i, path in enumerate(paths) if path.startswith("/papers/{"))
    literal = [i for i, path in enumerate(paths) if path.startswith("/papers") and "{" not in path]
    assert literal and max(literal) < first_param, paths


def test_platform_router_is_gated_at_router_level_not_per_endpoint(schema: dict[str, Any]) -> None:
    """``/platform/*`` 的 security 挂在 router 级 dependencies，不是逐端点——这里只能间接验证

    "端点确实存在且被 09 生成客户端时不会被漏掉"，真正的 404-not-403 行为由
    ``tests/api/test_auth.py`` 打真实请求验证。
    """
    assert "/platform/tenants" in schema["paths"]
