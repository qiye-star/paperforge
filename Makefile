# 仓库根 Makefile（新系统骨架）。见 docs/rebuild/02。
#
# 必须在 Git Bash 中运行。Windows 原生 make 从 PATH 找 sh.exe：Git Bash 下能找到（= bash），
# PowerShell/cmd 下找不到会静默退回 cmd.exe，同一份 Makefile 会跑成两种语言而不报错。
ifeq ($(OS),Windows_NT)
ifneq ($(shell uname -o 2>/dev/null),Msys)
$(error 请在 Git Bash 中运行 make。当前不是 MSYS 环境，make 会退回 cmd.exe 静默出错。)
endif
endif

OPENAPI_JSON := frontend/packages/api-client/openapi.json

.DEFAULT_GOAL := help
.PHONY: help install lint lint-be lint-fe test test-be api worker web contract contract-check

help:
	@echo "install | lint | test | api | worker | web | contract | contract-check"

install:
	cd backend && uv sync --all-packages
	cd frontend && pnpm install

lint: lint-be lint-fe

lint-be:
	cd backend && uv run ruff check .
	cd backend && PYTHONUTF8=1 uv run mypy packages/*/src
	cd backend && PYTHONUTF8=1 uv run lint-imports

# 必须在 frontend/ 根上跑一次，不能 pnpm -r lint ——
# eslint-plugin-boundaries 的 pattern 是相对 cwd 匹配的，per-package 运行会让边界规则整体失效。
lint-fe:
	cd frontend && pnpm lint

test: test-be

test-be:
	cd backend && uv run pytest -q

api:
	cd backend && uv run uvicorn jianti_api.main:app --reload --port 8000

worker:
	cd backend && uv run arq jianti_worker.settings.WorkerSettings

web:
	cd frontend && pnpm --filter @jianti/teacher dev

# docs/rebuild/06 第三节：后端导出 schema → 前端生成 TS 类型 → tsc 校验。用 --out 而不是
# shell 的 `>` 重定向——见 jianti_api/export_openapi.py 顶部注释，重定向会在导出失败时
# 留下一个 0 字节文件，把下一步的失败报成一个和真实原因无关的巨大 diff。
contract:
	cd backend && uv run python -m jianti_api.export_openapi --out ../$(OPENAPI_JSON)
	cd frontend && pnpm --filter @jianti/api-client run codegen
	cd frontend && pnpm --filter @jianti/api-client exec tsc --noEmit

# CI 的契约漂移门：先跑一遍 contract 重新生成，再看有没有未提交的差异。本阶段（06）只交付
# 这个 make 目标本身；接进真正的 CI 工作流留给 15 阶段（质量保障与上线）——这个仓库目前
# 没有 .github/ 目录，也还没有任何一条阶段的验收真的在 CI 里跑过。
contract-check: contract
	git diff --exit-code -- frontend/packages/api-client/
