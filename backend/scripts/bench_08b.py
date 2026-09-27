#!/usr/bin/env python3
"""08b 真实基准测试驱动脚本——docs/rebuild/08b §5 / docs/rebuild/16。

对每一份真实 PDF：读 `frontend/packages/domain/scripts/run-path-a.ts` 的产出（路径 A
的 `text_parse_result.json`/`pages.json`/每页 JPEG），建一个真实 `Document` + `Page` 行、
真实上传页面 JPEG 到 MinIO、建一个真实 `document_jobs` 行（queued），然后**调用与
`jianti_worker.tasks.extraction._run_claimed` 完全相同的调用序列**——`claim_job()` 领取
真实租约 → `resolve_profile()` 解密真实模型配置 → `assemble_extraction_request()` →
`run_extraction_stream()`（真的调用一次模型）→ `reconcile_document()`——不经过 HTTP/
FastAPI/arq 进程，但走的是与真实 worker 完全相同的 `jianti_domains.ingestion.service`
三个纯函数 + 真实 adapters（`SqlExtractionRepository`/`MinioStorage`/`HttpModelGateway`/
`PillowCropper`），唯一的区别是任务由这个脚本自己触发而不是由 arq 从队列里取。

**只用于隔离的一次性基准测试环境**（docs/rebuild/08b 计划书第 5 节）——不要对着共享的
开发/生产数据库跑这个脚本：它会真的创建 tenant/model_profile/document 行、真的花模型
调用的钱。

用法::

    cd backend
    set -a; source .env.benchmark; set +a
    export BENCH_MODEL_PROTOCOL=anthropic-messages   # 可选，默认这个值
    export BENCH_MODEL_BASE_URL=https://...           # 必填，真实模型服务地址
    export BENCH_MODEL_NAME=deepseek-flash            # 必填
    export BENCH_MODEL_API_KEY=sk-...                 # 必填，只从环境变量读，
                                                       # 绝不写进代码/提交记录
    export EXTRACTION_VERIFY_PROTOCOL_ENABLED=false   # 可选，默认 true（清单核实协议）；
                                                       # 设 false 复测旧协议作对照，否则走清单驱动
                                                       # 核实协议——直接读同一个
                                                       # `jianti_core.config.settings` 开关，
                                                       # 与真实 worker 完全一致，不是这个
                                                       # 脚本自己另开的一个参数。
    uv run python scripts/bench_08b.py \
        ../frontend/packages/domain/tmp-bench-out \
        --stem 2020答案 --stem 2021答案

省略 `--stem` 时处理目录下发现的全部 `<stem>.text_parse_result.json`。

跑完打印每份文档的 `both_agree` 等级分布，并把汇总写进
`<输出目录>/bench_08b_report.json`，供后续填 `docs/rebuild/16-真实题库导入验证.md`
表格用。
"""

from __future__ import annotations

import argparse
import asyncio
import hashlib
import json
import os
import secrets
import sys
from collections import Counter
from pathlib import Path
from uuid import UUID, uuid4

from sqlalchemy import select

from jianti_adapters.db.enums import TenantKind
from jianti_adapters.db.models.bank import Question, QuestionExtractionVariant
from jianti_adapters.db.models.billing import ModelProfile
from jianti_adapters.db.models.identity import Tenant
from jianti_adapters.db.models.ingestion import Document, DocumentJob, Page
from jianti_adapters.db.session import session_scope
from jianti_adapters.ingestion.cropper import PillowCropper
from jianti_adapters.ingestion.repository import SqlExtractionRepository
from jianti_adapters.models.config import load_model_gateway_config
from jianti_adapters.models.factory import get_model_gateway
from jianti_adapters.models.metered import MeteredModel
from jianti_adapters.models.registry import resolve_profile
from jianti_adapters.models.repository import ScopedQuotaRepository, ScopedUsageRepository
from jianti_adapters.models.secret_box import encrypt_secret
from jianti_adapters.queue.lease import claim_job
from jianti_adapters.storage.factory import get_storage
from jianti_core.config import settings as app_settings
from jianti_core.errors import JiantiError, LeaseLostError, WorkerInternalError
from jianti_core.time import now
from jianti_core.types import Role, TenantContext
from jianti_domains.enums import (
    DocumentJobStatus,
    DocumentStatus,
    ExtractionAgreement,
)
from jianti_domains.ingestion.service import (
    ExtractionFailure,
    IdempotentReplay,
    assemble_extraction_request,
    reconcile_document,
    run_extraction_stream,
)
from jianti_domains.model_calls import ModelProfileScope, ModelProtocol
from jianti_domains.storage_keys import Bucket, page_key
from jianti_worker.heartbeat import LeaseHeartbeat


async def _create_tenant_and_profile(
    *, base_url: str, model_name: str, api_key: str, protocol: ModelProtocol
) -> tuple[UUID, UUID]:
    async with session_scope() as session:
        tenant = Tenant(id=uuid4(), name="08b 基准测试租户", kind=TenantKind.PERSONAL)
        session.add(tenant)
        await session.flush()

        config = load_model_gateway_config()
        ciphertext, iv = encrypt_secret(api_key, config)
        profile = ModelProfile(
            id=uuid4(),
            tenant_id=tenant.id,
            display_name="08b 基准测试模型",
            provider=protocol,
            scope=ModelProfileScope.TENANT,
            base_url=base_url,
            model=model_name,
            api_key_ciphertext=ciphertext,
            api_key_iv=iv,
            api_key_mask=f"****{api_key[-4:]}" if len(api_key) >= 4 else "****",
            is_multimodal=True,
            enabled=True,
        )
        session.add(profile)
        await session.flush()
        return tenant.id, profile.id


async def _create_document(*, tenant_id: UUID, profile_id: UUID, stem: str, out_dir: Path) -> UUID:
    text_parse_result = json.loads((out_dir / f"{stem}.text_parse_result.json").read_text(encoding="utf-8"))
    pages_meta = json.loads((out_dir / f"{stem}.pages.json").read_text(encoding="utf-8"))

    storage = get_storage()
    document_id = uuid4()

    async with session_scope() as session:
        session.add(
            Document(
                id=document_id,
                tenant_id=tenant_id,
                name=f"{stem}.pdf",
                mime_type="application/pdf",
                status=DocumentStatus.EXTRACTING,
                page_count=len(pages_meta),
                text_parse_result=text_parse_result,
            )
        )
        await session.flush()

        for page_entry in pages_meta:
            page_number = int(page_entry["pageNumber"])
            jpeg_path = out_dir / page_entry["jpegFile"]
            data = jpeg_path.read_bytes()
            sha256 = hashlib.sha256(data).hexdigest()
            key = page_key(document_id, page_number, sha256, "jpg")
            await storage.put_bytes(key, data, bucket=Bucket.DOCUMENTS, content_type="image/jpeg")

            session.add(
                Page(
                    id=uuid4(),
                    tenant_id=tenant_id,
                    document_id=document_id,
                    page_number=page_number,
                    storage_key=key,
                    width=int(page_entry["jpegWidth"]),
                    height=int(page_entry["jpegHeight"]),
                    text_layer=page_entry["textLayer"],
                    image_hypotheses=page_entry["imageHypotheses"],
                )
            )

        session.add(
            DocumentJob(
                document_id=document_id,
                tenant_id=tenant_id,
                profile_id=profile_id,
                status=DocumentJobStatus.QUEUED,
            )
        )

    return document_id


async def _run_extraction(*, tenant_id: UUID, document_id: UUID) -> tuple[str, dict[str, object]]:
    """镜像 `jianti_worker.tasks.extraction._run_claimed` 的调用序列——见本文件顶部说明。

    失败路径同样镜像 `_run_claimed`/`_report_failure`：真实截断/协议违约发生时必须
    调用一次带 `failure=...` 的 `reconcile_document()` 把这次尝试落成 `FAILED`/
    `RETRY_WAIT`。这不是抄近路的装饰——第一次省略这一步复测时就真的踩到了：前两份
    文档失败后 `document_jobs` 永远卡在 `processing`，吃光了这个基准测试租户的并发
    容量（`extraction_default_concurrency` 默认 2），第三份起全部因为"并发容量
    不足"连 `claim_job` 都拿不到，一份文档的失败连锁拖垮了后面全部文档。
    """
    worker_id = f"bench-{uuid4()}"
    async with session_scope() as session:
        claimed = await claim_job(session, document_id, worker_id=worker_id, now=now())
    if claimed is None:
        raise RuntimeError(
            f"claim_job 未能领取 document_id={document_id} 的租约"
            "（不是 queued 状态 / 租户已暂停识别 / 并发容量不足）"
        )

    repo = SqlExtractionRepository(tenant_id=tenant_id, document_id=document_id, lease_owner=worker_id)
    storage = get_storage()
    state = None

    try:
        async with session_scope() as session:
            profile = await resolve_profile(
                session, tenant_id=tenant_id, requested_id=claimed.profile_id, requires_vision=True
            )

        ctx = TenantContext(tenant_id=tenant_id, role=Role.TEACHER, user_id=None)
        model = MeteredModel(
            get_model_gateway(), quota=ScopedQuotaRepository(), sink=ScopedUsageRepository(tenant_id), ctx=ctx
        )
        cropper = PillowCropper()

        # 与 `_run_claimed` 一致：整卷流式调用可能跑到接近/超过 90 秒的租约有效期
        # （尤其是响应更慢的"pro"档模型处理大卷子时），必须用同一个心跳机制每 25 秒
        # 续租一次，否则脚本自己领的租约会在流没跑完时就被判定丢失。
        host_task = asyncio.current_task()
        assert host_task is not None  # noqa: S101 -- 恒运行在 asyncio.run() 起的 Task 里
        async with LeaseHeartbeat(document_id=document_id, worker_id=worker_id, host_task=host_task):
            plan = await assemble_extraction_request(
                repo=repo,
                storage=storage,
                profile=profile,
                verify_protocol_enabled=app_settings.extraction_verify_protocol_enabled,
            )
            if isinstance(plan, IdempotentReplay):
                result = await reconcile_document(repo=repo, storage=storage)
                return str(result.decision.job_status.value), dict(result.diagnostics)

            state = await run_extraction_stream(
                plan, model=model, repo=repo, storage=storage, cropper=cropper
            )
            result = await reconcile_document(repo=repo, storage=storage, state=state)
            return str(result.decision.job_status.value), dict(result.diagnostics)
    except LeaseLostError:
        raise
    except JiantiError as exc:
        failure_result = await reconcile_document(
            repo=repo,
            storage=storage,
            state=state,
            failure=ExtractionFailure(
                code=exc.code,
                message=str(exc),
                retryable=exc.retryable,
                attempt=claimed.attempt,
                retry_after_seconds=exc.retry_after_seconds,
                rnd=secrets.randbelow(1_000_000) / 1_000_000,
            ),
        )
        return str(failure_result.decision.job_status.value), dict(failure_result.diagnostics)
    except Exception as exc:
        wrapped = WorkerInternalError(f"08b 基准脚本内部错误：{type(exc).__name__}: {exc}")
        failure_result = await reconcile_document(
            repo=repo,
            storage=storage,
            state=state,
            failure=ExtractionFailure(
                code=wrapped.code, message=str(wrapped), retryable=wrapped.retryable, attempt=claimed.attempt
            ),
        )
        return str(failure_result.decision.job_status.value), dict(failure_result.diagnostics)


async def _collect_stats(document_id: UUID) -> dict[str, object]:
    async with session_scope() as session:
        variant_rows = (
            await session.execute(
                select(QuestionExtractionVariant.question_id, QuestionExtractionVariant.agreement)
                .join(Question, Question.id == QuestionExtractionVariant.question_id)
                .where(Question.document_id == document_id)
            )
        ).all()
        question_rows = (
            await session.execute(
                select(Question.status, Question.needs_human_review).where(
                    Question.document_id == document_id
                )
            )
        ).all()

    # 每道题可能有 source=vision/text 两行，但 `agreement` 在两行上是同一个值
    # （persist_question 从同一个 QuestionDraft.agreement 写出）——按 question_id 去重。
    agreement_by_question: dict[UUID, str] = {}
    for question_id, agreement in variant_rows:
        agreement_by_question[question_id] = agreement.value
    agreement_counts = Counter(agreement_by_question.values())
    total = len(agreement_by_question)
    both_agree = agreement_counts.get(ExtractionAgreement.BOTH_AGREE.value, 0)

    needs_review_count = sum(1 for _, needs_review in question_rows if needs_review)

    return {
        "totalQuestions": total,
        "agreementCounts": dict(agreement_counts),
        "bothAgreeRatio": (both_agree / total) if total else None,
        "needsHumanReviewCount": needs_review_count,
        "questionRowCount": len(question_rows),
    }


def _discover_stems(out_dir: Path) -> list[str]:
    return sorted(
        p.name.removesuffix(".text_parse_result.json") for p in out_dir.glob("*.text_parse_result.json")
    )


async def _main() -> int:
    parser = argparse.ArgumentParser(
        description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter
    )
    parser.add_argument("out_dir", type=Path, help="run-path-a.ts 的输出目录")
    parser.add_argument(
        "--stem", action="append", dest="stems", help="只处理这些文件（可重复）；省略则处理目录下全部"
    )
    args = parser.parse_args()

    out_dir: Path = args.out_dir
    stems = args.stems or _discover_stems(out_dir)
    if not stems:
        print(f"{out_dir} 下没有找到任何 *.text_parse_result.json", file=sys.stderr)
        return 1

    base_url = os.environ.get("BENCH_MODEL_BASE_URL")
    model_name = os.environ.get("BENCH_MODEL_NAME")
    api_key = os.environ.get("BENCH_MODEL_API_KEY")
    protocol_raw = os.environ.get("BENCH_MODEL_PROTOCOL", ModelProtocol.ANTHROPIC_MESSAGES.value)
    missing = [
        name
        for name, value in (
            ("BENCH_MODEL_BASE_URL", base_url),
            ("BENCH_MODEL_NAME", model_name),
            ("BENCH_MODEL_API_KEY", api_key),
        )
        if not value
    ]
    if missing:
        print(f"缺少环境变量：{', '.join(missing)}——见本文件顶部说明", file=sys.stderr)
        return 1
    assert base_url is not None and model_name is not None and api_key is not None  # noqa: S101 -- 上面已校验过

    tenant_id, profile_id = await _create_tenant_and_profile(
        base_url=base_url, model_name=model_name, api_key=api_key, protocol=ModelProtocol(protocol_raw)
    )
    print(f"基准测试租户 tenant_id={tenant_id}，模型配置 profile_id={profile_id}")

    report: dict[str, object] = {}
    for stem in stems:
        print(f"\n=== {stem} ===")
        try:
            document_id = await _create_document(
                tenant_id=tenant_id, profile_id=profile_id, stem=stem, out_dir=out_dir
            )
            outcome, diagnostics = await _run_extraction(tenant_id=tenant_id, document_id=document_id)
            stats = await _collect_stats(document_id)
            stats["documentId"] = str(document_id)
            stats["outcome"] = outcome
            stats["protocol"] = "verify" if app_settings.extraction_verify_protocol_enabled else "legacy"
            stats["diagnostics"] = diagnostics
            report[stem] = stats
            print(f"document_id={document_id} outcome={outcome}")
            print(json.dumps(stats, ensure_ascii=False, indent=2))
        except Exception as exc:
            print(f"{stem} 失败：{type(exc).__name__}: {exc}", file=sys.stderr)
            report[stem] = {"error": f"{type(exc).__name__}: {exc}"}

    report_path = out_dir / "bench_08b_report.json"
    report_path.write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8")
    print(f"\n汇总已写入 {report_path}")
    return 0


if __name__ == "__main__":
    sys.exit(asyncio.run(_main()))
