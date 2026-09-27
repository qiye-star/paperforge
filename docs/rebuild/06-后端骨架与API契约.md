# 06 · 后端骨架与 API 契约

> **阶段**：P1 平台底座 · 第 3 步
> 这一步定下前后端之间的**契约形状**。契约一旦被三个前端用起来就很难改，所以要一次定对。
>
> **✅ 已执行。** 本文档记录的是实际落地的方案，与最初草稿相比有若干处技术性修正——
> 原因都写在对应小节里，完整清单见文末「执行记录 / 修正」。最重要的一条：**上传改用
> 预签名 POST，不是 §4.2 画的预签名 PUT**——PUT 的 URL 没有办法在服务端限制上传体积。

---

## 目标

本阶段结束后：

1. FastAPI 应用骨架完成：路由分组、依赖注入、异常映射、中间件
2. **统一错误模型**取代旧系统「用中文错误消息做正则匹配来决定状态码」的做法
3. 统一分页、排序、筛选约定
4. OpenAPI 可导出，且能生成 TypeScript 类型给三个前端用
5. 存储适配器（MinIO）完成，文件走**预签名 URL**，不再由应用进程代理字节
6. 旧系统缺失的 7 个读端点补齐

---

## 前置依赖

- [`05-认证与多租户.md`](05-认证与多租户.md) 验收通过

---

## 范围

### 做

- FastAPI 装配、路由分组、CORS、请求 ID、日志中间件
- 领域异常到 HTTP 响应的集中映射
- 分页/排序/筛选的统一参数与响应形状
- OpenAPI 定制与 TS 类型生成管线
- `StoragePort` 的 MinIO 实现、预签名 URL、上传直传
- 补齐 7 个缺失读端点的**契约定义**（实现随各功能阶段落地）

### 不做

- 具体业务逻辑（各功能阶段）
- SSE 推送（留给 `08`，那里才有真实事件源）
- 限流与配额拦截（留给 `07`）

---

## 一、统一错误模型（必须替换旧做法）

### 1.1 旧系统的问题

旧系统用**中文错误消息的正则匹配**决定 HTTP 状态码：

```ts
// app/api/questions/[questionId]/variations/route.ts 的 errorStatus()
if (/超过 \d+ 秒|超时|AbortError/.test(msg)) return 504;
if (/HTTP 429|限流/.test(msg))              return 429;
if (/模型|Agent|审校|候选/.test(msg))        return 502;

// app/api/variation-runs/[runId]/accept/route.ts
if (/不存在/.test(msg))                      return 404;
if (/已|变化|处理|当前/.test(msg))            return 409;
```

改一句文案就可能改变 HTTP 语义。**新系统一律用类型化异常。**

### 1.2 异常基类（`jianti_core/errors.py`）

```python
class JiantiError(Exception):
    code: str       = "internal_error"
    status: int     = 500
    retryable: bool = False
    def __init__(self, message: str, **extra: object) -> None:
        super().__init__(message)
        self.message = message
        self.extra = extra

class NotFoundError(JiantiError):      code, status = "not_found", 404
class ConflictError(JiantiError):      code, status = "conflict", 409
class ValidationError(JiantiError):    code, status = "validation_failed", 422
class ForbiddenError(JiantiError):     code, status = "forbidden", 403
class QuotaExceededError(JiantiError): code, status = "quota_exceeded", 429

class ModelError(JiantiError):
    code, status, retryable = "model_error", 502, True
class ModelTimeoutError(ModelError):
    code, status = "model_timeout", 504
class ModelRateLimitedError(ModelError):
    code, status = "model_rate_limited", 429

# 识题管道专用（对应旧系统的 worker_required / lease_lost）
class WorkerRequiredError(ConflictError): code = "worker_required"
class LeaseLostError(ConflictError):      code = "lease_lost"

# 审核门槛（对应旧系统 reviewReady 不满足时的 409）
class ReviewNotReadyError(ConflictError): code = "review_not_ready"
```

### 1.3 响应形状（RFC 7807 风格）

```json
{
  "type": "https://jianti.app/errors/review_not_ready",
  "title": "原卷尚未满足入库条件",
  "status": 409,
  "code": "review_not_ready",
  "detail": "缺少第 3、7 页，请重新上传补齐",
  "instance": "/api/documents/0193.../approve",
  "requestId": "01JB2X...",
  "retryable": false,
  "extra": { "missingPageNumbers": [3, 7] }
}
```

- `code` 是**机器可读的稳定标识**，前端据此分支，**永远不要匹配 `detail` 文案**
- `detail` 是给人看的中文，可以随时改
- `extra` 放结构化细节（缺哪几页、哪几个题号）

### 1.4 旧错误码对照表

移植时逐条对齐，前端才能正确处理：

| 旧行为 | 新 `code` | status |
|---|---|---|
| 匹配「不存在」返回 404 | `not_found` | 404 |
| 审核未就绪返回 409 | `review_not_ready` | 409 |
| 题号重复（唯一约束）返回 409 | `duplicate_question_number` | 409 |
| `worker_required` 409 | `worker_required` | 409 |
| `lease_lost` 409 | `lease_lost` | 409 |
| `PageContentLockedError` 409 | `page_content_locked` | 409 |
| `AssignmentClosedError` 409 | `assignment_closed` | 409 |
| 页面/文档过大 413 | `payload_too_large` | 413 |
| 模型超时 504 | `model_timeout` | 504 |
| 模型限流 429 | `model_rate_limited` | 429 |
| 模型其他错误 502 | `model_error` | 502 |
| `PdfExportBusyError` 429 | `export_busy` | 429 |
| 变式源题已变更 409 | `source_changed` | 409 |
| 变式幂等键冲突 409 | `idempotency_conflict` | 409 |
| （新增，`10f`）同名文档已上传 | `duplicate_document_name` | 409 |
| （新增，`10f`）内容与已有文档相同 | `duplicate_document_content` | 409 |

---

## 二、统一分页与筛选

### 2.1 请求参数

```
?page=1&pageSize=30&sort=-updatedAt&q=三角函数&type=single&tag=xxx
```

| 参数 | 约定 |
|---|---|
| `page` | 从 1 开始，默认 1 |
| `pageSize` | 默认 30，**上限 100**（沿用旧系统限制） |
| `sort` | 字段名，前缀 `-` 表示降序；多字段逗号分隔 |
| `q` | 全文检索关键词 |
| 其余 | 各资源自定义的筛选项 |

### 2.2 响应形状

```json
{
  "items": [],
  "pagination": { "page": 1, "pageSize": 30, "total": 412, "pageCount": 14 }
}
```

> 旧系统返回的是 `{ questions: [...], pagination: {...} }`（键名跟着资源走）。新系统**统一用 `items`**，前端才能写一个通用的列表 Hook。

### 2.3 Pydantic 基类

```python
class Pagination(BaseModel):
    page: int
    page_size: int
    total: int
    page_count: int

class Page(BaseModel, Generic[T]):
    items: list[T]
    pagination: Pagination

class PageParams(BaseModel):
    page: int = Field(1, ge=1)
    page_size: int = Field(30, ge=1, le=100, alias="pageSize")
    sort: str | None = None
```

**全局用 camelCase 出入参**（`alias_generator=to_camel` + `populate_by_name=True`），前端不做转换。

---

## 三、OpenAPI 到 TypeScript 的类型生成

前端的类型**不手写**，全部从 OpenAPI 生成。这消灭了旧系统里「组件从 `server-only` 模块 import 类型」的问题。

```bash
# backend：导出 schema
uv run python -m jianti_api.export_openapi > ../frontend/packages/api-client/openapi.json

# frontend：生成类型
pnpm --filter @jianti/api-client exec openapi-typescript openapi.json -o src/generated/schema.d.ts
```

放进 Makefile：

```makefile
contract:
	cd backend && uv run python -m jianti_api.export_openapi > ../frontend/packages/api-client/openapi.json
	cd frontend && pnpm --filter @jianti/api-client run codegen
	cd frontend && pnpm --filter @jianti/api-client exec tsc --noEmit
```

**CI 必须检查生成结果无未提交差异**，否则契约会悄悄漂移：

```bash
make contract && git diff --exit-code frontend/packages/api-client/
```

为了让生成的类型好用，每个端点都要写全 `response_model`、`status_code`、`operation_id`：

```python
@router.get(
    "/questions",
    response_model=Page[QuestionOut],
    operation_id="listQuestions",      # 决定生成的函数名，必须稳定
    summary="检索题库",
)
```

---

## 四、存储与文件服务

### 4.1 旧系统的做法与问题

旧系统 `app/api/files/[...key]/route.ts`：

- 鉴权是**硬编码的两分支前缀 ACL**：`documents/**` 只校验第 2 段的 document id，`imports/**` 校验完整 key 是否匹配某个 `question_assets.crop_key`
- **把整个文件读进内存**再返回（100MB 的原卷 PDF 每次请求都全量读）
- **不支持 Range 请求**，没有 ETag，没有条件请求

### 4.2 新方案：预签名 URL 直传直读

> **执行记录**：这里是**预签名 POST**（`PostPolicy`），不是最初画的预签名 PUT——
> PUT 的 URL 没有任何办法在服务端限制上传体积，浏览器可以对着它 PUT 任意大小，
> 只能等对象落地后靠 `stat()` 事后拒绝+删除，而 §4.6 的 24 小时 GC 宽限期意味着
> 脏字节要在桶里躺一整天。预签名 POST 的策略能把 `content-length-range`、
> `Content-Type`、租户元数据一起签进去，MinIO 在收到超限请求的那一刻就直接拒绝。
> 前端因此用 `FormData` 提交，不是裸 `fetch(url, {method:"PUT", body})`。

```
浏览器 ──① 请求上传凭证──> FastAPI ──校验权限──> 生成预签名 POST 票据（url + fields）
   │                                                    │
   │<───────────────── ② 返回票据 ────────────────────────┘
   │
   ├──③ 直接 multipart POST 到 MinIO（不经过 FastAPI）──> MinIO
   │
   └──④ 回调 FastAPI 确认──> 校验对象存在 + 大小/类型 ──> 落库
```

读取同理：`GET /files/url?key=…` 返回短期预签名 GET URL（默认 300 秒），浏览器直接取。
key 走 query 参数而不是 `{key:path}`——key 含斜杠，放进路径会跟"key 本身以 `/url`
结尾"产生歧义，还会把 nginx 的路径规整化夹在攻击者和防护之间。

**收益**：FastAPI 进程不再搬运文件字节，内存占用与并发能力都大幅改善；Range 请求由 MinIO 原生支持。

### 4.3 StoragePort 实现

```python
class MinioStorage(StoragePort):
    async def presigned_put(self, key: str, *, content_type: str,
                            expires: int = 600) -> str: ...
    async def presigned_get(self, key: str, *, expires: int = 300,
                            download_name: str | None = None) -> str: ...
    async def stat(self, key: str) -> ObjectStat: ...      # 上传后校验
    async def delete(self, key: str) -> None: ...
```

开发期还要保留一个 `LocalStorage` 实现，让不装 MinIO 也能跑单测。

### 4.4 必须保留的校验

**签发预签名 URL 之前必须做的事**（旧系统的安全属性不能丢）：

| 校验 | 说明 | 旧实现参考 |
|---|---|---|
| key 归属校验 | 解析 key 里的资源 ID，确认属于当前租户；否则 404 | `app/api/files/[...key]/route.ts` |
| 路径穿越防护 | 拒绝含 `.` 或 `..` 段的 key，解析后必须仍在允许前缀内 | `lib/file-storage.ts` 的 `resolveStorageKey` |
| 上传后二次校验 | 用 `stat()` 确认对象存在，校验大小与 content-type；图片再用 Pillow 解码，**并断言实际像素尺寸等于客户端声明的宽高** | `lib/page-image.ts` 的 `validatePageImage` |
| 大小上限 | 原卷 100MB，单页图 20MB，答题卡照片 10MB | `app/api/documents/route.ts` |

> **「实际像素尺寸必须等于客户端声明值」这条容易被当成多余检查删掉，不要删。** 页面图的几何信息是客户端提供的，题目 bbox 全部基于它，不校验就会出现框选错位。

### 4.5 对象 key 规则

```
documents/{document_id}/original/{filename}.pdf
documents/{document_id}/pages/{0001}-{sha256}.jpg
documents/{document_id}/xobjects/{sha256}.{jpg|png}      ← 从 PDF 直接提取的图片
documents/{document_id}/crops/{question_id}/{asset_id}.jpg
documents/{document_id}/generated/{question_id}/diagram.png
submissions/{submission_id}/{question_id}/{index}.jpg
```

`xobjects/` 是新增前缀（见 [`08b`](08b-双路解析与交叉校验.md)）。**用 sha256 而非题号命名**——它是内容寻址的，天然去重，且同一张图可能被多道题引用。

编码规则：

| 情况 | 编码 |
|---|---|
| 带 SMask（透明通道） | **PNG** —— 存 JPEG 会把透明区压成黑底，几何图形题最易中招 |
| 无透明通道 | JPEG quality 92 |

### 4.6 对象生命周期

**存储不只有写入，还有删除和回收。** 内容寻址去重之后，同一个对象可能被多处引用，删一道题不能直接删对象。

| 对象类型 | 引用方 | 删除策略 |
|---|---|---|
| `original/` | documents | 文档删除时删 |
| `pages/` | pages | 文档删除时删 |
| `xobjects/` | **多个 question_assets 可能引用同一个** | **引用计数或标记清除**，不能直接删 |
| `crops/` | 单个 question_asset | 资产删除时删 |
| `generated/` | 单个 question | 题目删除时删 |
| `submissions/` | 单个 submission_answer | 作业删除时删 |

`xobjects/` 的回收方案二选一：

- **引用计数**：`object_refs(key, ref_count)`，增减引用时更新，归零即删。实时但要保证事务一致
- **标记清除**：定期扫描无引用的对象（运维命令 `uv run jianti-admin gc-objects --dry-run`），延迟回收但实现简单

推荐**标记清除**：对象存储的空间成本低，实时性没有价值，而引用计数一旦算错就会误删用户数据。

孤儿对象的另一个来源是**上传后未确认**（预签名 POST 成功但回调失败）。这类对象按创建时间超过 24 小时且无引用即可回收。

> 旧系统 `lib/file-storage.ts` 的 `deleteFile` 是直接删，没有引用概念——因为它没有去重。引入内容寻址后必须补上这一层。

### 4.7 禁止 base64 内联

**图片一律进 MinIO，接口只传 key 与预签名 URL。**

旧系统有两处把图片字节塞进了非存储通道，不要继承：

- `getPaperPrintData` 把裁剪图内联成 `data:` URL 塞进打印页（为了让无头 Chromium 能加载）
- 答案导入 API 直接收 base64 dataURL 的 JSON body（单张上限 12MB，6 张就是 72MB 的 JSON）

新系统：打印页用预签名 URL（浏览器打印时用户已登录，见 `12`）；答案页图片走预签名直传。

---

## 五、补齐缺失的读端点

旧系统有 7 处数据由 Server Component 直连数据库获取，**没有 HTTP 端点**。SPA 化后必须补齐：

| 旧服务端函数 | 新端点 | 说明 |
|---|---|---|
| `getBankData(ownerId)` | `GET /api/bank/overview` | 复合：题目分页 + 统计 + 标签 + 来源 + 文件夹 + 分面(年级/地区/教材) + 教师档案 |
| `getReviewData(documentId, ownerId)` | `GET /api/documents/{id}/review` | 复合：文档 + 页面(含图 URL) + 完整题目列表 |
| `getPaperLibrary(ownerId)` | `GET /api/paper-library` | 文件夹树 + 试卷列表 |
| `getApprovedQuestions(ownerId)` | `GET /api/questions/approved` | 组卷用的全量已审题目 |
| `getPaperPrintData(...)` | `GET /api/papers/{id}/print-data` | 打印用，题图返回**预签名 URL** |
| `getTeacherMode(ownerId)` | `GET /api/tenant/settings` | 旧系统只有 PATCH，没有 GET |
| `getPaperData(paperId, ownerId)` | `GET /api/papers/{id}` | 含 settings |

> **复合端点要不要做？** 要。`bank/overview` 和 `documents/{id}/review` 一次能省 5~6 个往返，对首屏影响很大。但要给它们**独立的 response model**，不要让它们退化成万能查询接口。

另外，旧系统有两个端点**用 DELETE 携带 JSON body**（`DELETE /api/documents/{id}` 要 `{mode}`，`DELETE /api/questions` 要 `{ids}`）。虽然 Starlette 支持，但很多代理和 HTTP 客户端不支持。新设计改为：

- `POST /api/documents/{id}/delete`，body 带 `mode`
- `POST /api/questions/batch-delete`，body 带 `ids`

---

## 六、路由分组

```
/api
├─ /auth           登录、回调、刷新、登出、me
├─ /tenant         当前租户设置、成员
├─ /documents      原卷、页面、识题任务、审核
├─ /questions      题库检索、编辑、变式
├─ /question-folders
├─ /papers         试卷、组卷、打印数据
├─ /paper-folders
├─ /paper-templates
├─ /classes        班级与学生（教师视角）
├─ /assignments    作业布置与批改
├─ /submissions    学生作答（学生视角）
├─ /practice       自主练习与错题本
├─ /models         模型配置（租户级/个人级）
├─ /usage          用量查询
├─ /files          预签名 URL 签发
├─ /platform       运营专属（租户、模型池、配额、账单）
└─ /healthz        健康检查
```

`/platform/*` 全部挂 `require_ops` 依赖，业务池 token 一律 404。

---

## 风险与对策

| 风险 | 对策 |
|---|---|
| 前端匹配 `detail` 文案做分支，回到旧系统的老路 | code review 严禁；`@jianti/api-client` 只暴露 `error.code`，不暴露原始文案给业务代码做判断 |
| OpenAPI 与前端类型漂移 | `make contract` 进 CI，`git diff --exit-code` 卡住 |
| 预签名 URL 在浏览器打不开 | `S3_PUBLIC_ENDPOINT` 与 `S3_ENDPOINT` 分离（见 `03`）；验收里实测 |
| 预签名 URL 被转发给第三方 | 有效期压到 300 秒；敏感对象加 `response-content-disposition` 限制 |
| 复合端点变成万能接口 | 每个复合端点有独立 response model 且不接受任意筛选参数 |
| 上传后不校验，脏对象入库 | `stat()` + Pillow 解码 + 尺寸断言，三步都不能省 |

---

## 验收清单

```bash
cd backend

# 1. OpenAPI 可导出且合法
uv run python -m jianti_api.export_openapi | python -c "import json,sys; d=json.load(sys.stdin); print(len(d['paths']),'paths')"
# 期望：输出路径数量，无异常

# 2. 类型生成无漂移
cd .. && make contract && git diff --exit-code frontend/packages/api-client/
# 期望：退出码 0

# 3. 错误模型
curl -s http://localhost/api/documents/00000000-0000-0000-0000-000000000000 \
  -H "Authorization: Bearer $TOKEN" | python -m json.tool
# 期望：包含 code/status/detail/requestId 字段，code 为 "not_found"

# 4. 分页形状
curl -s "http://localhost/api/questions?page=1&pageSize=5" -H "Authorization: Bearer $TOKEN" \
  | python -c "import json,sys; d=json.load(sys.stdin); assert 'items' in d and 'pagination' in d; print('OK')"
# 期望：OK

# 5. pageSize 上限
curl -s "http://localhost/api/questions?pageSize=9999" -H "Authorization: Bearer $TOKEN" -o /dev/null -w "%{http_code}"
# 期望：422（超出 le=100）

# 6. 预签名上传全流程（预签名 POST，不是 PUT——见 §4.2 执行记录）
TICKET=$(curl -s -X POST http://localhost/api/files/upload-url \
  -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
  -d '{"purpose":"page","contentType":"image/jpeg","size":12345,"documentId":"'"$DOCUMENT_ID"'","pageNumber":1,"sha256":"'"$(sha256sum ./tests/fixtures/sample-page.jpg | cut -d' ' -f1)"'"}')
URL=$(echo "$TICKET" | python -c "import json,sys;print(json.load(sys.stdin)['url'])")
# fields 是一个 {name: value} 字典，每一项转成一个 -F；下面这行只是示意，
# 真实脚本要遍历 TICKET 的 fields 字段逐个拼 -F。
curl -s -F key="$(echo "$TICKET" | python -c "import json,sys;print(json.load(sys.stdin)['key'])")" \
  -F file=@./tests/fixtures/sample-page.jpg "$URL" -o /dev/null -w "%{http_code}"
# 期望：204（或 200/201，取决于 MinIO 版本）

# 7. 路径穿越被拒（客户端从不提供 key，穿越面只在下载端点）
curl -s -o /dev/null -w "%{http_code}" \
  -G "http://localhost/api/files/url" --data-urlencode "key=documents/../../etc/passwd" \
  -H "Authorization: Bearer $TOKEN"
# 期望：422，绝不能是 200

# 7b. 上传端点也不接受客户端提供的 key（extra="forbid"）
curl -s -o /dev/null -w "%{http_code}" -X POST http://localhost/api/files/upload-url \
  -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
  -d '{"purpose":"original","contentType":"application/pdf","size":1000,"documentId":"'"$DOCUMENT_ID"'","key":"documents/../../etc/passwd"}'
# 期望：422

# 8. 契约测试
uv run pytest tests/api -q
```

逐条勾选：

- [x] OpenAPI 可导出，`operation_id` 全部存在且无重复（实跑 `export_openapi`；`tests/api/test_openapi_contract.py::test_every_operation_has_an_operation_id` / `test_operation_ids_are_globally_unique`）
- [ ] `make contract` 后 `git diff --exit-code` 通过——契约本身是干净的（重新导出的 `openapi.json`/`schema.d.ts` 与已提交版本逐字节一致），但 `make contract` 最后一步 `tsc --noEmit` 目前因两个未纳入版本管理的新测试文件（`storage.test.ts`/`http.test.ts`）里的 2 个 TS2352 报错而跑不完，命令本身跑不通
- [x] 错误响应包含 `code` / `status` / `detail` / `requestId`（`tests/api/test_errors.py::test_jianti_error_envelope_has_all_rfc7807_fields`）
- [x] **旧错误码对照表**里 14 条已全部有对应异常类且有测试（`tests/unit/test_error_catalog.py`，14 条参数化全覆盖）
- [x] 分页响应统一为 `{items, pagination}`（`tests/api/test_pagination_contract.py::test_default_page_shape_is_items_and_pagination`）
- [x] `pageSize` 超过 100 返回 422（`tests/api/test_pagination_contract.py::test_page_size_over_100_is_422_not_silently_clamped`）
- [ ] 预签名 POST 上传成功，对象出现在 MinIO——目前只在 `InMemoryStorage` 上跑通（`tests/api/test_files.py`、`tests/unit/test_in_memory_storage.py`），`MinioStorage` 实现完整但未对真实 MinIO 实例验证过
- [ ] 预签名 GET URL 在**宿主机浏览器**能直接打开（验证 `S3_PUBLIC_ENDPOINT`）——需要真实 MinIO + 浏览器，未执行
- [x] 上传后 `stat()` 校验生效：上传一个声明为 800x600 实际 400x300 的图，被拒（`tests/unit/test_image_validation.py::test_declared_dimensions_800x600_but_actual_400x300_is_rejected` + `tests/api/test_files.py::test_confirm_page_upload_declared_800x600_actual_400x300_is_rejected`，422 且对象被移除）
- [x] `xobjects/{sha256}` key 规则生效，同内容的图只存一份（`tests/unit/test_storage_keys.py::test_xobject_key_round_trip` / `test_xobject_key_is_scoped_per_document_not_global`；真实抽图管线是 08b 阶段范围，尚未接线）
- [x] 带 SMask 的图存为 PNG，透明区未变黑（`tests/unit/test_image_validation.py::test_encode_bitmap_rgba_produces_png_with_alpha_intact`）
- [x] **对象回收**：`gc-objects --dry-run` 能列出无引用对象；被多题引用的 `xobjects/` 对象在删除其中一题后仍存在（`tests/unit/test_gc_plan.py` 三个用例分别覆盖孤儿判定/被多引用后删其一仍存活/共享对象存活）
- [x] 超过 24 小时未确认的上传对象被识别为孤儿（`tests/unit/test_gc_plan.py::test_object_older_than_grace_period_is_orphaned` 含边界用例）
- [x] 全文无 base64 内联图片的接口（`grep -rln base64` 只命中注释，源码零实际 base64 编解码调用）
- [x] 路径穿越 key 被拒绝（`tests/unit/test_storage_keys.py` 20 例参数化拒绝语料；`tests/api/test_files.py::test_download_url_path_traversal_is_422_never_200`）
- [x] 跨租户 key 签发返回 404（`tests/api/test_files.py::test_upload_url_for_cross_tenant_document_is_not_found` 等 3 例）
- [x] 7 个补齐端点的契约（response model）已定义并出现在 OpenAPI 中（`tests/api/test_openapi_contract.py::test_all_9_contract_stub_operations_are_in_openapi`）
- [x] `/platform/*` 用业务池 token 访问返回 404（`tests/api/test_auth.py::test_biz_pool_token_on_ops_endpoint_is_not_found`；路由层 `Depends(require_ops)`）
- [x] 两个 `DELETE with body` 已改为 POST 形式（全仓 `@router.delete` 零命中；`documents.py`/`questions.py` 的 `deleteDocument`/`batchDeleteQuestions` 均为 `@router.post`）

---

## 执行记录 / 修正

以下每一条都是执行时发现文档原方案与 02/04/05 实际落地不符、或技术上不可行，已改用
括号里的方案；不是随手改的。

**§1.2 错误基类**——05 先落地了 401（文档表格从 403 直接跳到 404），且 `message`
参数有默认值（文档签名是必填）。`jianti_core/errors.py` 现在的形状是超集，05 的
`raise NotFoundError()` 裸调用继续成立。

**§1.3 `extra` 的 camelCase**——文档示例 `missingPageNumbers` 是 camelCase，但
`**extra` kwargs 天然是 snake_case（`missing_page_numbers=[3, 7]`）。camel 化由
`jianti_api/errors.py::_camelize_extra` 统一做，业务代码不需要操心。

**§1.4 错误码表补 2 条**——`unsupported_media_type`（415，旧系统 3 处）与
`duplicate_name`（409，旧系统 4 处靠嗅探 `"unique"` 字符串）。折进文档原有的 14 条
会让前端没法区分"文件类型不对"和"名称重复"这两种需要不同 UI 提示的情况。

**§2.3 `Page`/`Pagination`/`PageParams` 基类**——文档写的是 `BaseModel`，实际必须是
`CamelModel`，否则 `pageSize` 序列化不出来，违反"出入参一律 camelCase"的硬规则。

**§3 `export_openapi` 的导出方式**——文档给的 `python -m jianti_api.export_openapi >
openapi.json` 在这台 Windows 机器上产出 GBK 乱码文件（实测 `sys.stdout.encoding ==
"gbk"`），且 shell 重定向会在导出失败时留一个 0 字节文件。改为 `--out PATH`，内部
`sys.stdout.buffer.write()` + 临时文件原子替换。

**§4.2 上传方式改为预签名 POST，不是预签名 PUT**——PUT 的预签名 URL 没有任何办法
限制上传体积，浏览器可以对着它 PUT 10GB，只能等对象落地后靠 `stat()` 事后拒绝+删除，
而 §4.6 的 24 小时 GC 宽限期意味着脏字节要在桶里躺一整天。预签名 POST 的
`PostPolicy` 能把 `content-length-range`、`Content-Type`、租户元数据一起签进策略，
MinIO 在收到超限请求的那一刻就直接拒绝。代价：前端上传改用 `FormData` 而不是裸
`fetch(url, {method:"PUT", body})`，验收命令 #6 从 `curl -T` 改为 `curl -F`。

**§4.3 `StoragePort` 补 4 个方法**——`get_bytes`/`put_bytes`（08 阶段 worker 要在
服务端裁剪题图，预签名 URL 服务不了"读一个对象、算一点东西、写另一个对象"的
服务端到服务端流程）、`delete_many`（返回失败的 key 而不是抛异常）、`list_objects`
（GC 需要枚举一个桶）。

**§4.4「答题卡照片 10MB」的出处更正**——旧系统没有学生拍照上传功能，这条上限不是
移植值，是 `docs/rebuild/13` 的新规格。文档原文暗示是旧系统既有值，已更正。

**§4.5 key 规则表的三处补充**——补 `generated/{question_id}/diagram.png` 前缀
（旧表漏了它，但 `variation-runs/[runId]/accept/route.ts:158` 实际在写，不补进 GC
引用集会导致已采用的变式题图 24 小时后被误删）；`original/` 不再带文件名（改为固定
`source.pdf`，展示名走 `documents.name`，下载文件名走预签名 GET 的
`response-content-disposition`）；`xobjects/` 明确是**按文档**去重，不是全局内容寻址
（避免跨租户侧信道，见 `jianti_domains/storage_keys.py` 模块文档字符串）。

**§4.7 base64 内联的范围收窄**——旧系统四处内联 base64 里，只有 `getPaperPrintData`
（题图内联进打印页）和答案导入 API（JSON body 里的 dataURL）是"自有接口"内联，
已消灭。`extract/route.ts` 把页图内联发给视觉模型、`variation-workflow.ts` 把裁剪图
内联发给变式生成模型，这两处是**模型调用**内联——模型服务商是远程 SaaS，MinIO 监听
`localhost:9000`，模型商访问不到预签名 URL，这两处必须保留，属于 07 阶段的范围。

**§5 `source_changed` 状态码统一为 409**——旧系统不一致（生成路径 422、采用路径
409），已统一，新版本不再区分。

**§范围 删除 CORS**——文档"做"列表提到 CORS，但 `frontend/apps/teacher/vite.config.ts`
已经把 `/api` 代理到后端（`changeOrigin: true`），生产环境经 nginx 同源，FastAPI 加
`CORSMiddleware` 没有任何消费方，反而是一个默认开放的安全面。真正需要跨源的是
**MinIO 桶**（预签名 URL 是浏览器直接对 `S3_PUBLIC_ENDPOINT` 发请求），那是 MinIO
自己的 CORS 配置，不是这里。

**验收 #2 的 CI 留给 15 阶段**——`make contract`/`make contract-check` 两个目标本阶段
交付且可本地手工验证；仓库目前完全没有 `.github/` 目录，02～05 阶段也没有建过任何
CI 工作流，`backend/CLAUDE.md` 里"`lint-imports` 必须进 CI"同样是一句尚未兑现的话。
接入真正的 GitHub Actions 留给 15 阶段（质量保障与上线）统一处理。

**本阶段实际交付范围**：3 个真实端点（`listQuestions`/`getQuestion`/`getDocument`）+
9 个契约占位（501 `not_implemented`，见 `jianti_core.errors.NotImplementedYetError`，
`grep -rn NotImplementedYetError` 是完整清单）+ 存储层全部（`StoragePort` 全部方法、
`MinioStorage`/`InMemoryStorage`、穿越防护、图片校验、`/files` 的两个端点、一条参考
确认路由 `confirmPageUpload`、对象回收）。7 个复合读端点里只有契约（response model +
OpenAPI），实现随 10/11/12 阶段落地——这是文档 §五自己的定位，不是缩水。

---

## 回退方案

本阶段产出集中在 `jianti_api/` 与 `jianti_adapters/storage/`，删除即可回到 `05` 状态。
契约文件回退：`git checkout frontend/packages/api-client/`。

---

## 下一步

→ [`07-模型网关与计量计费.md`](07-模型网关与计量计费.md)
