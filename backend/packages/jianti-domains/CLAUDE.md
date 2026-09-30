# jianti-domains

**业务规则的唯一归属地。** 纯逻辑，零 IO，零框架依赖——这是整个后端最需要守住边界的一层。

> **当前状态：06（后端骨架与 API 契约）执行时补齐了 `storage_keys.py` 与
> `StoragePort` 的完整定义；07（模型网关与计量计费）补全了 `ports.ModelPort`、
> 新增顶层 `model_calls.py`（三协议 `StrEnum` + 值对象）与 `billing/` 全部纯逻辑；
> 08（异步任务与识题管道）落地了 `ingestion/` 全部纯逻辑**（schema/prompts/
> stream_parser/normalize/numbering/review/retry/ports/service）**，并新增顶层
> `enums.py`（14 个共享枚举，从 `jianti_adapters.db.enums` 移出）**；08b（双路解析与
> 交叉校验）补上 `ingestion/{doc_kind,degrade,crossvalidate,parse_result_json}.py`
> ——`doc_kind.py` 判定文档类型，`degrade.py` 判定要不要退回单路视觉、单张图片走
> XObject 还是渲染裁剪，`crossvalidate.py` 是核心：7 字段比对 + 5 级一致性判定 +
> `questions_only` 答案豁免 + 图片四维裁决，`parse_result_json.py` 是
> `ParsedQuestion`/`ParseResult` 的 JSON 线上格式（序列化给 `service.py` 用、
> 反序列化给 `jianti_adapters` 用，两个方向共享一份字段定义，避免两处分叉）——
> `bank`/`papers`/`teaching` 三个领域仍是骨架。实施见
> [`docs/rebuild/02`](../../../docs/rebuild/02-仓库骨架与包解耦.md)、
> [`docs/rebuild/06`](../../../docs/rebuild/06-后端骨架与API契约.md)、
> [`docs/rebuild/07`](../../../docs/rebuild/07-模型网关与计量计费.md)、
> [`docs/rebuild/08`](../../../docs/rebuild/08-异步任务与识题管道.md)、
> [`docs/rebuild/08b`](../../../docs/rebuild/08b-双路解析与交叉校验.md)文末执行记录。
>
> 10d（`docs/rebuild/10d`）：顶层 `taxonomy.py`（学科/学段/预置标签，前后端一致性测试）；`ingestion/schema.py`
> 新增 `ParsedSpan`/`ParseDiagnostic`/`ParsedMaterial`；`ingestion/review_view.py` 的 `review_diagnostics`（漏题检查）；
> `ingestion/classification.py`（学科判定 + 词表编号标签，纯逻辑 + 经 Port 编排）；`crossvalidate.py` 的空纠正判一致、
> `suspicious` 差异与 `answer_letters`（只取作为选项字母出现的字母）；`normalize.py` 的 `regionHints` → 估算框；
> `review.decide_review` 新增 `answer_required`/`text_flagged`——有答案的卷里答案为空、路径 A 报了吞题的题，两路一致也不自动入库。
>
> 10e（`docs/rebuild/10e`）：顶层 `enums.py` 新增 `RegionPart`（`schema.SpanPart` 即它）/`LooseImageStatus`/`LooseImageReason`；
> `ingestion/schema.py` 的 `ParsedLooseImage`、`ParseResult.loose_images`（`parse_result_json` 容错反序列化，`roleHint` 未知取值当没给）；
> 新 `ingestion/loose_images.py`（候选组装：下一题在前、推荐只标下一题；重新识别替换计划：已决定的保留、`pending` 原地更新 / 删除；
> §8.1 的 `plan_bind_target`——一图多题的落点，决策 37——与 `is_bare_material` 空壳材料判定）；
> 新 `ingestion/regions.py`（按 part 替换自动框、主框只跟题面框）；`integrity.py` 第六档 `PENDING_IMAGES`（优先级最低）；
> `review_view` 的 `pending_image` 诊断；`ports.py` 的 `LooseImageDraft`/`RegionDraft.part`/`replace_loose_images`。
>
> 10f（`docs/rebuild/10f`）：顶层 `text_compare.py`（`normalize_text` 从 `crossvalidate` 移来，`bank` 与 `ingestion` 共用，
> `crossvalidate` 重新导出）；`ingestion/document_dedup.py` 加 `document_name_key`（同名）、`page_fingerprint`/`match_document_content`
> （整卷内容，≥ 3 页可比、≥ 90% 一致）；`bank/question_groups.py`（题目指纹、同文档撞指纹、主版本排序、加入换主版本、离组计划、
> 答案不一致判定——与 `bank/dedupe.py` 的崩溃修复无关）。指纹 v2：单选 / 多选记为同一类、去掉 `$`；改指纹组成要升
> `FINGERPRINT_VERSION` 并跑 `jianti-admin backfill-merge --rebuild`。
>
> 11（`docs/rebuild/11`，题库与变式，执行记录见该文档文末）：顶层 `enums.py` 补 `VariationDiagramMode`/`VariationDifficulty`
> （另四个变式枚举从 `jianti_adapters.db.enums` 移入，回导出保持身份不变）；`taxonomy.py` 补 `CHINA_REGIONS`/`GRADES_BY_STAGE`/
> `ALL_GRADES`/`textbook_editions`/`contextual_preset_tags`（与前端 `education-taxonomy.ts` 由 `test_taxonomy_parity.py` 钉死一致）；
> `bank/` 从骨架落成十个纯逻辑模块：`provenance.py`（`is_variation_question`）、`variation_hash.py`（内容哈希，R3 黄金测试对齐旧
> JS 逐字节）、`text_rules.py`（`js_length`/`comparable_stem`/`balanced_math`/图形引用正则，R11 以旧代码为准）、`diagrams.py`
> （题图 DSL 解析与 SVG 生成，逐字节对齐旧 `lib/question-diagrams.ts`）、`variation_rules.py`（§2.2 规则层：结构校验/候选池
> 筛选/审校复验）、`variation_prompts.py`（生成/审校提示词）、`variations.py`（前置校验、`run_variation_workflow` 编排、
> `GENERATED_DOCUMENT_MIME`、`STALE_RUN_AFTER = 15min`）、`folders.py`（自定义文件夹树，含环保护）、`search.py`（检索谓词、
> `UNSET` 哨兵）、`profile.py`（教师档案校验）、`access.py`。变式内容哈希（`00-ROADMAP.md` 风险 R3）已有黄金测试锁定，
> 见下文「关键数值」段。
>
> 12（`docs/rebuild/12`，组卷与打印，执行记录见该文档文末）：`folder_tree.py` 从 `bank/folders.py` 提到顶层（R11，与
> `storage_keys.py`/`ports.py` 同样的理由——`domain-isolation` 契约只管六个领域子包互不 import，顶层兄弟模块六个领域
> 都能合法 import）：`MAX_FOLDER_DEPTH = 8`、`normalize_folder_name`/`folder_depth`/`subtree_depth`/`check_create`/
> `check_move`，后两者新增 `scope_label` 关键字参数（区分「题库」/「卷库」的超限文案，其余参数照 `bank/folders.py`
> 原样保留）；`bank/folders.py` 改为回导出，`bank` 领域的既有测试一行不改。`storage_keys.py` 新增
> `PRINT_PRESIGN_TTL_SECONDS = 600`。`papers` 领域从骨架落成五个纯逻辑模块：`presets.py`（`PaperPreset` 枚举，四个键，
> R1——唯一数据源在前端 `@jianti/domain::paper-presets.ts`，后端只校验键，`test_paper_preset_parity.py` 解析 TS 源码
> 钉住两边键集合一致）、`settings.py`（`PaperSettingsIO` v1 结构存取，R2，读到不合法的旧数据整体回落默认设置）、
> `items.py`（`ItemSpec`/`check_score`/`check_items`/`total_score`，R4 分值步长、R7 材料同板块连续性校验）、
> `smart_fill.py`（`plan_smart_fill`，R16：候选池「从未被引用的在前」排序，先补空板块再按板块顺序轮转）、
> `print_view.py`（`PrintVariant`/`strip_for_variant`，R12——学生变体去答案与答案图，答案变体的材料只留标题、
> 不留正文，D2）。

> 14（`docs/rebuild/14` 执行记录）：新增 `audit.py`（`AuditAction`、`scrub_detail`，零 IO）、`identity/ports.py::CasdoorAdminPort`、`identity/invitations.py`（token/哈希/7 天过期/状态流转/初始密码）、
> `identity/policy.py`（`Action` 27 → 32）、`bank/public_bank.py`（公共题合成文档命名等纯规则）、`papers/preset_definition.py` + `preset_v1.json`（与前端 v1 黄金一致）、
> `teaching/roster_csv.py`（名册 CSV，收集全部行错误）、`teaching/school_reports.py`（校级报表纯逻辑）。`bank/access.py::can_delete_question` 对 `visibility=public` 恒否。

## 结构

```
src/jianti_domains/
├─ identity/     租户、用户、角色、权限策略
├─ ingestion/    原卷、页面、识题任务、审核不变量
├─ bank/         题目、标签、文件夹、变式
├─ papers/       试卷、模板、排版
├─ teaching/     班级、学生、作业、批改
├─ billing/      用量归一化、成本、计费周期、配额规则、降级判定、细粒度授权（07，已落地）
├─ ports.py         向外声明的接口（Protocol）——StoragePort / ModelPort 均已完整定义
├─ model_calls.py   ModelPort 签名用到的枚举与值对象（07，见下）
└─ storage_keys.py  对象 key 的语法：构造、解析、穿越防护（06，见下）
```

## 三条硬边界

1. **只能依赖 `jianti-core`**
2. **禁止 import `sqlalchemy` / `httpx` / `minio` / `arq` / `fastapi` / `PIL`** —— 由 import-linter 的 `domain-purity` 契约拦截
3. **六个领域互不 import** —— 由 `domain-isolation` 契约拦截。跨领域协作在 `jianti-api` / `jianti-worker` 编排

收益：`tests/unit/` 里的测试**断网也能跑**，不需要 PostgreSQL、MinIO 或任何容器。

`storage_keys.py` 跟 `ports.py` 一样放在顶层而不是六个领域子包之一——`domain-isolation`
契约只约束 `jianti_domains.<domain>` 那六个子包互不 import，顶层兄弟模块六个领域都能
合法 import。

## Port：领域定义接口，adapters 实现

```python
class StoragePort(Protocol):
    async def presigned_upload(self, key: str, *, bucket, content_type, max_bytes,
                               tenant_id, expires=...) -> PresignedUpload: ...
    async def presigned_get(self, key: str, *, bucket, expires=..., download_name=None,
                            content_type=None) -> str: ...
    async def stat(self, key: str, *, bucket) -> ObjectStat | None: ...
    async def get_bytes(self, key: str, *, bucket, max_bytes, offset=0, length=None) -> bytes: ...
    async def put_bytes(self, key: str, data: bytes, *, bucket, content_type) -> ObjectStat: ...
    async def delete(self, key: str, *, bucket) -> None: ...
    async def delete_many(self, keys, *, bucket) -> Sequence[str]: ...
    def list_objects(self, *, bucket, prefix="") -> AsyncIterator[ObjectStat]: ...

class ModelPort(Protocol):
    def stream(self, request: ModelCallRequest) -> AsyncIterator[ModelDelta]: ...
    async def complete(self, request: ModelCallRequest) -> ModelCallResult: ...
```

领域逻辑只认 Protocol，不认 MinIO 或 httpx。测试时传假实现（`jianti_adapters.storage.
memory.InMemoryStorage` 是 `StoragePort` 唯一的假实现；`jianti_adapters.models.fake.
ScriptedModel` 是 `ModelPort` 唯一的假实现，见各自模块文档字符串）。

`ModelPort` 按「流式与否」切分，不按「视觉与否」——`ModelCallRequest`（住顶层
`model_calls.py`，`ports.py` 不能 import `jianti_domains.billing`，否则会在 08
`ingestion` import `ports` 时造出一条间接的 `domain-isolation` 违规）里 `images`
为空即是纯文本调用。`billing/` 子包是这条 Port 唯一的计量/计费纯逻辑归属地：
`protocols.py`（三协议 body 构建）、`stream_events.py`（SSE 解帧）、`usage.py`
（token 用量归一化）、`cost.py`（成本计算）、`periods.py`（Asia/Shanghai 计费周期，
固定 `+08:00` 不用 `ZoneInfo`——本机无 `tzdata`）、`quota.py`（配额规则）、
`retry.py`（400 降级判定）、`base_url.py`（连接地址纯语法校验）、`access.py`
（细粒度授权，`ProfileOwnership` 由调用方从 ORM 行翻译而来，不镜像枚举）。

`presigned_upload` 签发的是**预签名 POST**（`method` 字段恒为 `"POST"`），不是 PUT——
PUT 的 URL 无法在服务端限制上传体积。`storage_keys.py` 的 key 语法只产出纯 ASCII 字符串，
六个构造函数（`original_key`/`page_key`/`xobject_key`/`crop_key`/`generated_key`/
`submission_image_key`）+ `parse_key()`（解析 + 穿越防护，白名单文法、拒绝而非修复）。

## 必须守住的领域不变量

这些是产品的质量模型，移植时**每条配一个测试**。详见 `docs/rebuild/04` 第四节。

| 不变量 | 含义 |
|---|---|
| `approved` 与 `needs_human_review` 互斥 | 审核通过是终态 |
| 文档转 `failed` 时级联撤销其已审题目 | 可能是缺页情况下审的，不可信 |
| **reviewReady** | 页码连续 `1..pageCount` 且题号连续 `1..N` 才能离开审核 |
| 变式不能套娃 | `parent_question_id` / `parent_external_id` / `variation_kind` / `variation_review` 任一非空即为变式 |
| 审校分数线 75 | 低于则整批拒绝 |

## 移植旧代码时

`lib/` 里约 30 个模块是纯逻辑，可直接转写（退避、熔断、题号校验、跨页合并、组卷模板、教育分类、作业分析、变式规则引擎…）。对照表见 `docs/rebuild/15` 第 1.2 节。

**关键数值必须与旧实现一致**：退避 `[5,15,30,60,120,300,600,900]` 秒、题图重叠阈值 `0.72`、审校线 `75`、默认并发 `2`、最大尝试 `8`。

**变式内容哈希要跨语言逐字节对齐**（`docs/rebuild/11` 第三节）：
`json.dumps(obj, ensure_ascii=False, separators=(",", ":"))`，键顺序照旧实现。必须有黄金测试。
