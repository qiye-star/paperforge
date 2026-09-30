# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project

拣题 (Jianti) — a local-first Next.js app for teachers: import PDF exam papers, extract questions via
multimodal LLMs, review/correct them against the original scan, build a searchable question bank,
generate variations, and compose new papers for printing. Everything (SQLite DB, original PDFs, page
images, cropped question images, encrypted model API keys) lives under `data/` on the local machine —
there is no cloud backend.

## ⚠️ 重构进行中：两套代码并存

本仓库正在**全新重写**为多角色在线平台（FastAPI + SQLAlchemy/PostgreSQL + 三个 React SPA +
Casdoor + Docker Compose/MinIO）。目前两套代码并存：

| 目录 | 状态 | 说明 |
|---|---|---|
| `app/` `components/` `lib/` `db/` `drizzle/` `tests/` `scripts/` | **运行中的旧系统** | Next.js 单体，仍是唯一可用版本。整个迁移期作为**参考实现**保留，直到重构文档 15 阶段才下线 |
| `backend/` `frontend/` `deploy/` | **新系统进行中** | 02～14 阶段已执行（含 13c；14 = B 端运营与学校管理，2026-09-30，真实栈验收清单尚未勾选），各自 `CLAUDE.md` 记录当前落地范围；15 起尚未开始 |
| `docs/rebuild/` | **重构文档（权威）** | 16 份实施手册，串行执行 |

**动手前先读 [`docs/rebuild/00-ROADMAP.md`](docs/rebuild/00-ROADMAP.md)** —— 16 条已拍板的决策、
15 个阶段的验收门、风险登记册都在那里。需求变更时先改它，再改下游文档，最后才改代码。

规则：

- 新代码**不得 import 旧代码**；旧代码不要为了配合新架构而改
- 阶段严格串行，前一阶段验收未过不要开下一阶段
- 各子目录的 `CLAUDE.md` 说明了该包的职责与边界，进到某个目录工作前先看它
- 三个最高风险：识题管道要先从 `app/api/extract/route.ts` 抽成服务函数再移植；Casdoor 运营池与
  业务池必须隔离；变式内容哈希要跨语言逐字节对齐

以下内容描述的是**旧系统**。

## Commands

```bash
npm run dev              # start dev server on :3050 (fixed port)
npm run build && npm start   # production build + start on :3050
npm test                 # node --test over tests/*.test.mjs (uses --experimental-strip-types, no bundler)
npm run lint              # eslint . (ignores .next, data)
npm run doctor            # check Node/DB/data-dir/browser environment locally
npm run db:generate        # drizzle-kit generate — regenerate drizzle/*.sql from db/schema.ts after a schema edit
```

Run a single test file directly, e.g.:

```bash
node --experimental-strip-types --test tests/job-lease.test.mjs
```

Verification scripts under `scripts/` (`verify-queue.mjs`, `verify-variation-workflow.mjs`,
`verify-review-fixes.mjs`) exercise specific subsystems end-to-end against a real SQLite file; use them
when touching the extraction queue, variation workflow, or review/finalization logic respectively.

Backup/restore (operate on the `data/` directory, not code):

```bash
npm run backup [-- <dir>]
npm run backup:verify -- <dir>
npm run restore -- <dir> --confirm   # app must be stopped first
```

Windows-only double-click launchers: `启动题库.cmd` (install + dev server + open browser) and
`关闭题库.cmd` (stop). Node 22.13–22.x is required (`.nvmrc` / `engines`).

## Architecture

### Database: schema vs. runtime migration are two separate paths

- [db/schema.ts](db/schema.ts) is the Drizzle schema, used for type inference and query building
  everywhere in `lib/`. Running `npm run db:generate` diffs it into a new file under `drizzle/` — these
  `.sql` files are a versioned record of schema changes, **not** what actually runs against the live
  database.
- [db/bootstrap.ts](db/bootstrap.ts)'s `initialize()` is what actually runs on first use each process:
  idempotent `CREATE TABLE IF NOT EXISTS` + a hand-maintained `upgrades` map that `ALTER TABLE ADD
  COLUMN`s anything missing, followed by a long list of one-off data-repair statements (recovering
  interrupted jobs, deduplicating questions, fixing invariants after a crash mid-write, etc.). When you
  add a column or table, update **both** `db/schema.ts` and the raw SQL / `upgrades` map in
  `db/bootstrap.ts` — a schema-only change will not reach an existing user's SQLite file.
- [db/index.ts](db/index.ts) wires `drizzle-orm/sqlite-proxy` directly onto `better-sqlite3` (not the
  usual `drizzle-orm/better-sqlite3` driver), with WAL mode, foreign keys, and busy-timeout pragmas set
  once per process via a `globalThis` singleton (`getSqlite()` / `getDb()`). Use `sqliteTransaction()`
  from `db/index.ts` for anything that must be atomic — it wraps `better-sqlite3`'s own `IMMEDIATE`
  transaction, not a Drizzle transaction.
- Every table carries an `ownerId` defaulting to `"local-demo"` — the single-teacher local identity.
  `lib/server.ts`'s `requestOwner()` reads it from an `oai-authenticated-user-id` header, trusting it
  unconditionally. This is safe only because a trusted reverse proxy is required for any non-local,
  multi-user deployment (see README's 数据与安全 section) — never treat that header as verified inside
  application code.

### Extraction pipeline (PDF → reviewed questions)

Upload → per-page render/store → queue a per-document job → whole-document multimodal extraction →
human review → finalize into the question bank. Key modules in `lib/`:

- `document-upload.ts` / `page-image.ts` / `file-storage.ts` — receive and persist original PDFs and
  rendered page images (SHA-256 checksums, dedup).
- `extraction-queue.ts` + `job-lease.ts` — a durable, lease-based job queue backed by the
  `document_jobs` / `extraction_runs` tables (not an in-memory queue): workers acquire a
  time-boxed lease, heartbeat it, and a crashed/killed process's lease simply expires so another worker
  can pick the job back up. `extraction-retry.ts` / `extraction-circuit.ts` implement backoff and a
  global circuit breaker that pauses a teacher's whole queue after repeated failures.
- `extraction-run.ts` / `streaming-extraction.ts` — send **all pages of one document in a single
  multimodal request** so questions, answers, and analyses are correlated with full-document context,
  then commit the whole result in one transaction (`document-finalization.ts`) — never a partial
  per-page commit.
- `vision-model.ts` / `text-model.ts` / `model-protocols.ts` — protocol adapters for the three supported
  APIs (OpenAI Chat Completions, OpenAI Responses, Anthropic Messages); reasoning/thinking is always
  forced off for extraction calls.
- `model-profiles.ts` / `secret-box.ts` — model connection profiles with the API key AES-GCM-encrypted
  at rest (`MODEL_KEY_ENCRYPTION_SECRET`, or an auto-generated per-install key at
  `data/.model-key-secret`); API responses only ever return a masked key.

### Question bank & variations

- `question-repository.ts`, `question-folder-rules.ts`, `question-bulk-actions.ts` — search/filter,
  custom nested folders, plus non-destructive "smart" folders derived from grade/region/textbook.
- `question-variations.ts` / `variation-workflow.ts` — variation generation is itself a two-agent
  pipeline (generator model → deterministic rule checks → independent reviewer model, or a single-pass
  "fast" mode) gated by a content-hash of the source question captured at generation time, so a
  candidate can't be promoted if the source question changed underneath it. Candidates live in
  `variation_candidates` and are excluded from search/paper-building until a teacher promotes one.
- `question-package.ts` / `question-package-format.ts` — the `.jianti` single-file export/import format
  (questions + tags + folders + cropped images); import runs under a DB unique constraint that rejects
  concurrent/duplicate package imports.

### Paper building & output

- `paper-draft.ts`, `paper-library.ts`, `paper-template-repository.ts` — paper composition, autosave
  drafts, and reusable templates (built-in + teacher-saved).
- `pdf-export.ts` — server-side PDF rendering via a real Chrome/Edge/Chromium binary (auto-detected, or
  `CHROMIUM_EXECUTABLE_PATH`), producing separate student and answer-key PDFs.

### School mode (classes/assignments/grading)

- `school-workflow.ts`, `assignment-analytics.ts`, `assignment-scores.ts` — an optional layer (classes,
  students, assignments, submissions, per-question scoring) built on top of the same `papers`/`questions`
  tables; gated by `app_settings.teacherMode` ("personal" vs. school-style multi-class use).

### App structure

- `app/api/**` — Next.js route handlers; each resource generally has a thin route file that calls into
  the corresponding `lib/*.ts` module rather than embedding logic inline.
- `app/**` (non-`api`) — pages for workspace/upload, review, bank, papers, assignments, settings.
- `components/**` — the interactive client components each page composes (`UploadWorkbench`,
  `ReviewWorkspace`, `QuestionBank`, `PaperBuilder`, `AssignmentWorkspace`, etc.).

## Testing conventions

- Tests are plain Node (`node:test` + `node:assert/strict`) `.mjs` files in `tests/`, run without a
  bundler via `--experimental-strip-types`, importing `lib/*.ts` modules directly.
- Most tests instantiate an in-memory `better-sqlite3` database (`new Database(":memory:")`) with just
  the minimal schema needed for the module under test, rather than going through `db/bootstrap.ts` —
  follow that pattern for new unit tests of `lib/` logic.
- `tests/fixtures/` holds shared fixture data (e.g. sample PDFs/images) for tests that need real files.
