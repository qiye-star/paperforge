# jianti-domains

## 职责

**业务规则的唯一归属地。** 纯逻辑，零 IO，零框架依赖——这是整个后端最需要守住边界的一层。同时在 `ports.py`
（及 `billing/ports.py`、`identity/ports.py`、`ingestion/ports.py`）用 `Protocol` 声明向外的接口，由 `jianti-adapters` 实现。

## 目录

```
src/jianti_domains/
├─ 顶层兄弟模块（六个领域都能合法 import）
│  ├─ enums.py          共享枚举（文档/题目/变式/区域/待绑定图片等，`jianti_adapters.db.enums` 回导出以保持身份不变）
│  ├─ taxonomy.py       学科/学段/年级/地区/教材版本/预置标签（与前端 education-taxonomy.ts 由 test_taxonomy_parity 钉死一致）
│  ├─ folder_tree.py    文件夹树规则（题库与卷库共用，MAX_FOLDER_DEPTH = 8，bank/folders.py 回导出）
│  ├─ task_retry.py     退避/重试判定（识题与批改共用；ingestion/retry.py 回导出）
│  ├─ json_output.py    模型 JSON 输出的 strip_fence / parse_json_object / bounded_text（bank 与 teaching 共用）
│  ├─ text_compare.py   normalize_text（crossvalidate 重新导出）
│  ├─ model_calls.py    ModelPort 签名用到的三协议 StrEnum 与值对象（ModelCallRequest 等）
│  ├─ storage_keys.py   对象 key 语法：六个构造函数 + parse_key() 穿越防护；PRINT_PRESIGN_TTL_SECONDS = 600
│  └─ ports.py          StoragePort / ModelPort（Protocol）
├─ audit.py    （顶层）AuditAction、scrub_detail（14）
├─ identity/   policy.py（32 个 Action × 角色，覆盖权限矩阵全部 128 格）、ports.py（成员关系 Port + CasdoorAdminPort）、invitations.py（token/哈希/7 天过期/状态流转/初始密码）
├─ ingestion/  识题管道纯逻辑（见下）
├─ bank/       题库与变式（见下）
├─ papers/     presets / settings / items / smart_fill / print_view / preset_definition + preset_v1.json（与前端 v1 黄金一致）
├─ teaching/   班级作业批改错题练习重练（见下）
└─ billing/    模型计量计费纯逻辑（见下）
```

**ingestion/**：`schema`（ParsedQuestion/ParseResult/ParsedSpan/ParsedMaterial/ParsedLooseImage 等）、`prompts`、`stream_parser`、
`normalize`（含 `regionHints` → 估算框）、`numbering`、`review`（`decide_review` 入库决策）、`review_view`（审核视图与漏题诊断）、
`integrity`（reviewReady 判定，第六档 `PENDING_IMAGES`）、`retry`、`ports`（`ExtractionRepositoryPort`/`ImageCropPort`/`TaskQueuePort`
等）、`service`（`assemble_extraction_request` / `run_extraction_stream` / `reconcile_document` 三个装配根函数，供 worker 与
基准脚本调用）；08b 双路：`doc_kind`、`degrade`、`crossvalidate`（7 字段比对 + 5 级一致性 + 图片四维裁决）、`parse_result_json`
（线上 JSON 格式，序列化与反序列化共享一份字段定义）、`manifest`（校验清单）；10 系列：`classification`（学科判定 + 词表编号标签）、
`loose_images`（待绑定图片候选、重新识别替换计划、`plan_bind_target`）、`regions`（按 part 替换自动框）、`document_dedup`（同名 / 整卷内容
查重）、`page_overwrite`（页面覆盖判定）、`answer_import` + `answer_matching`（答案卷补充导入）。

**bank/**：`provenance`（`is_variation_question`）、`variation_hash`（内容哈希）、`text_rules`、`diagrams`（题图 DSL 与 SVG）、
`variation_rules` / `variation_prompts` / `variations`（两阶段工作流编排，`STALE_RUN_AFTER = 15min`）、`folders`、`search`（`UNSET` 哨兵）、
`profile`、`access`（`can_delete_question` 对 `visibility=public` 恒否）、`public_bank`（公共题合成文档命名等纯规则）、`question_groups`（题目合并：指纹、主版本排序、离组计划）、`dedupe`（崩溃修复的重复题合并，与 `question_groups` 无关）。

**teaching/**：`scoring`（客观题判分、部分分）、`submission_state`（7 态状态机）、`mistakes`（错题入本）、`analytics`（作业报表）、
`codes`（8 位作业码）、`access`（任教班级权限判断）、`grading_prompts` / `grading_rules` / `grading`（AI 批改提示词、输出校验、单题批改编排）、
`comment_templates`（评语模板规范化，每类 50 条）、`roster_csv`（名册 CSV，收集全部行错误）、`school_reports`（校级报表纯逻辑）、`practice`（自主练习判定，不给部分分）、`retry`（作业交后重练：解锁判定、换题、重练得分）。

**billing/**：`protocols`（三协议 body 构建）、`stream_events`（SSE 解帧）、`usage`（token 用量归一化）、`cost`、`periods`
（Asia/Shanghai 计费周期，固定 `+08:00`，不用 `ZoneInfo`——本机无 `tzdata`）、`quota`、`retry`（400 降级判定）、`base_url`、
`access`（细粒度授权）、`profiles`（模型配置选择优先序与 `mask_secret`）、`catalog`（模型目录合并）、`usage_summary`（用量汇总）、
`ports`（billing 私有仓储接口）。

## 常用命令

```bash
cd backend
uv run pytest tests/unit -q           # 领域逻辑全部在这里测，断网可跑（约 2040 条）
PYTHONUTF8=1 uv run lint-imports      # domain-purity / domain-isolation / layers 契约
```

## 边界与约束

1. **只能依赖 `jianti-core`。**
2. **禁止 import `sqlalchemy` / `httpx` / `minio` / `arq` / `fastapi` / `PIL`** —— 由 import-linter 的 `domain-purity` 契约拦截。
3. **六个领域互不 import** —— 由 `domain-isolation` 契约拦截。跨领域协作在 `jianti-api` / `jianti-worker` 编排；共用件上提为顶层兄弟模块
   （做法：新建顶层模块，原位置回导出，既有测试一行不改——`folder_tree`、`task_retry`、`json_output`、`text_compare` 都是这么来的）。
4. `ports.py` 不能 import `jianti_domains.billing`，否则会造出间接的 `domain-isolation` 违规，所以 `ModelCallRequest` 住在顶层 `model_calls.py`。

收益：`tests/unit/` 里的测试**断网也能跑**，不需要 PostgreSQL、MinIO 或任何容器。

### Port：领域定义接口，adapters 实现

```python
class StoragePort(Protocol):
    async def presigned_upload(self, key, *, bucket, content_type, max_bytes, tenant_id, expires=...) -> PresignedUpload: ...
    async def presigned_get(self, key, *, bucket, expires=..., download_name=None, content_type=None) -> str: ...
    async def stat(self, key, *, bucket) -> ObjectStat | None: ...
    async def get_bytes(self, key, *, bucket, max_bytes, offset=0, length=None) -> bytes: ...
    async def put_bytes(self, key, data, *, bucket, content_type) -> ObjectStat: ...
    async def delete(self, key, *, bucket) -> None: ...
    async def delete_many(self, keys, *, bucket) -> Sequence[str]: ...
    def list_objects(self, *, bucket, prefix="") -> AsyncIterator[ObjectStat]: ...

class ModelPort(Protocol):
    def stream(self, request: ModelCallRequest) -> AsyncIterator[ModelDelta]: ...
    async def complete(self, request: ModelCallRequest) -> ModelCallResult: ...
```

领域逻辑只认 Protocol，不认 MinIO 或 httpx。测试假实现：`jianti_adapters.storage.memory.InMemoryStorage`（`StoragePort` 唯一假实现）、
`jianti_adapters.models.fake.ScriptedModel`（`ModelPort` 唯一假实现）。`ModelPort` 按「流式与否」切分，不按「视觉与否」——
`images` 为空即纯文本调用。`presigned_upload` 签发**预签名 POST**（`method` 恒为 `"POST"`），不是 PUT，因为 PUT 的 URL 无法在服务端限制上传体积。
`storage_keys.py` 只产出纯 ASCII key，`parse_key()` 用白名单文法，拒绝而非修复。

### 必须守住的领域不变量

产品的质量模型，每条配一个测试。详见 `docs/rebuild/04` 第四节。

| 不变量 | 含义 |
|---|---|
| `approved` 与 `needs_human_review` 互斥 | 审核通过是终态 |
| 文档转 `failed` 时级联撤销其已审题目 | 可能是缺页情况下审的，不可信 |
| **reviewReady** | 页码连续 `1..pageCount` 且题号连续 `1..N`，并且没有待绑定图片，才能离开审核 |
| 变式不能套娃 | `parent_question_id` / `parent_external_id` / `variation_kind` / `variation_review` 任一非空即为变式；变式题与合成文档永不进合并组 |
| 审校分数线 75 | 低于则整批拒绝 |
| 变式采用的内容哈希门 | 生成时记录来源题内容哈希，来源变了不能采用 |

### 关键数值与跨语言对齐

**关键数值必须与旧实现一致**：退避 `[5,15,30,60,120,300,600,900]` 秒、题图重叠阈值 `0.72`、审校线 `75`、默认并发 `2`、最大尝试 `8`。

**变式内容哈希要跨语言逐字节对齐**（`docs/rebuild/11` 第三节，风险 R3）：
`json.dumps(obj, ensure_ascii=False, separators=(",", ":"))`，键顺序照旧实现。黄金测试 `tests/unit/test_variation_hash.py` 与
`tests/unit/golden/variation_golden.json`（冻结夹具，不许手算/手改）。题图 SVG（`bank/diagrams.py`）同样逐字节对齐。
题目指纹（`bank/question_groups.py`）改组成要升 `FINGERPRINT_VERSION` 并跑 `jianti-admin backfill-merge --rebuild`。
试卷版式预设（`papers/presets.py`）的唯一数据源在前端 `@jianti/domain::paper-presets.ts`，后端只校验键，`test_paper_preset_parity.py` 钉住。

## 当前落地范围

六个领域子包均已落地，没有骨架：`identity`（05）、`billing`（07、10c）、`ingestion`（08、08b、10、10d~10f）、`bank`（10f、11）、
`papers`（12）、`teaching`（13、13c）。领域内没有遗留的 `NotImplementedYetError` 占位。

## 相关文档

`docs/rebuild/02`（包拆分）、`06`（存储层）、`07`（模型网关与计量）、`08` / `08b`（识题与双路）、`10d`~`10f`、`11`（变式）、
`12`（组卷）、`13`（作业）；`docs/plan/13c`（重练）。
