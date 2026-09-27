"""本地开发用：给示例教师加一条 personal 模型配置（10 阶段验收时设置页仍是占位）。

API Key 用 getpass 读取，不回显、不落任何日志；加密走应用自己的 encrypt_secret，
与 POST /api/models 写入的行完全同构。仅用于本机开发库。

用法（在 backend/ 下，任何终端）：
    uv run python scripts/add_model_profile_local.py
脚本自己读 ../deploy/.env，并把 DSN 主机从 host.docker.internal 换成 localhost（宿主机直连）。
"""

from __future__ import annotations

import asyncio
import getpass
import os
from pathlib import Path


def _load_deploy_env() -> None:
    env_file = Path(__file__).resolve().parents[2] / "deploy" / ".env"
    for raw in env_file.read_text(encoding="utf-8").splitlines():
        line = raw.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        key, _, value = line.partition("=")
        value = value.split(" #", 1)[0].strip().strip('"').strip("'")
        os.environ.setdefault(key.strip(), value)
    os.environ["DATABASE_URL"] = os.environ["DATABASE_URL"].replace("host.docker.internal", "localhost")


_load_deploy_env()

from sqlalchemy import select  # noqa: E402

from jianti_adapters.db.models.billing import ModelProfile  # noqa: E402
from jianti_adapters.db.models.identity import TenantMember, User  # noqa: E402
from jianti_adapters.db.session import session_scope  # noqa: E402
from jianti_adapters.models.config import load_model_gateway_config  # noqa: E402
from jianti_adapters.models.secret_box import encrypt_secret  # noqa: E402
from jianti_domains.billing.base_url import normalize_base_url  # noqa: E402
from jianti_domains.billing.profiles import mask_secret  # noqa: E402
from jianti_domains.model_calls import ModelProfileScope, ModelProtocol  # noqa: E402

PROTOCOLS = [p.value for p in ModelProtocol]


def ask(prompt: str, default: str) -> str:
    value = input(f"{prompt} [{default}]: ").strip()
    return value or default


async def main() -> None:
    teacher_name = ask("教师显示名", "示例教师")
    async with session_scope() as session:
        row = (
            await session.execute(
                select(User.id, TenantMember.tenant_id)
                .join(TenantMember, TenantMember.user_id == User.id)
                .where(User.display_name == teacher_name, TenantMember.role == "teacher")
                .order_by(User.updated_at.desc())
            )
        ).first()
        if row is None:
            raise SystemExit(f"找不到教师：{teacher_name}")
        user_id, tenant_id = row

        print("协议可选：", ", ".join(PROTOCOLS))
        protocol = ModelProtocol(ask("协议", ModelProtocol.OPENAI_CHAT_COMPLETIONS.value))
        base_url = normalize_base_url(ask("Base URL（填到 /v1 这一级，必须 https）", "https://api.openai.com/v1"))
        model = ask("模型名", "gpt-4o")
        display_name = ask("显示名", f"{model}（验收用）")
        api_key = getpass.getpass("API Key（不回显）: ").strip()
        if not api_key:
            raise SystemExit("API Key 为空，已取消")

        ciphertext, iv = encrypt_secret(api_key, load_model_gateway_config())
        profile = ModelProfile(
            tenant_id=tenant_id,
            display_name=display_name,
            provider=protocol,
            scope=ModelProfileScope.PERSONAL,
            base_url=base_url,
            model=model,
            api_key_ciphertext=ciphertext,
            api_key_iv=iv,
            api_key_mask=mask_secret(api_key),
            is_multimodal=True,
            created_by=user_id,
        )
        session.add(profile)
        await session.flush()
        print(f"已创建：{profile.id}  {display_name}  key={profile.api_key_mask}")


if __name__ == "__main__":
    asyncio.run(main())
