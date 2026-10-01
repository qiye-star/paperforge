# deploy/

Docker Compose 部署编排，两套用法共用一份基础 compose：

- **开发**（`docker-compose.yml` + `.env`）：redis + api + worker + grading-worker + web（nginx 内置三个前端）。
  本机复用宿主已有的 PostgreSQL 与 MinIO，Casdoor 用运维方自己部署的外部实例，见
  [`docs/rebuild/03`](../docs/rebuild/03-基础设施与本地环境.md)「五、Casdoor 初始化」。
- **生产**（`docker-compose.yml` + `docker-compose.prod.yml` + `.env`）：叠加层补上 postgres / minio / casdoor /
  caddy，Caddy 是唯一公网入口并自动签发 HTTPS。手册见 [`docs/deploy/生产部署.md`](../docs/deploy/生产部署.md)。

> **当前状态**：03（基础设施）、08（`worker`）、13（`grading-worker`）已执行；生产叠加层与 Caddy 已落地并写好手册。
> 15 阶段（CI、备份恢复演练、发布与回滚验证）尚未开始，仓库里还没有 `.github/`。

## 文件

| 路径 | 作用 |
|---|---|
| `docker-compose.yml` | 开发栈（也是生产的基础层） |
| `docker-compose.prod.yml` | 生产叠加层：postgres / minio / casdoor / caddy；`web` 不再发布 80；三个 worker/api 依赖 postgres、minio healthy |
| `api.Dockerfile` | 多阶段：`target: api`（uvicorn :8080）/ `target: worker`（arq，识题与批改共用镜像，只换入口） |
| `web.Dockerfile` | node 构建三个 SPA → nginx 运行层，一个镜像 |
| `nginx/nginx.conf`、`nginx/conf.d/jianti.conf` | 路由分发与 SSE 关缓冲 |
| `prod/Caddyfile` | 三个域名的反向代理（`APP_DOMAIN` / `AUTH_DOMAIN` / `S3_DOMAIN`）+ 自动 HTTPS |
| `prod/init-postgres.sh` | 生产 postgres 首次启动时建 `jianti`、`casdoor` 两个库和角色 |
| `.env.example` / `.env.production.example` | 开发 / 生产环境变量模板；真正的 `.env` 已被 gitignore |
| `scripts/healthcheck.sh` | 自动跑验收清单里能自动化的部分 |
| `scripts/init-host-postgres.sql`、`scripts/init-minio.sh` | 开发机：在宿主 PG 上建库和角色 / 在宿主 MinIO 上建桶 |
| `scripts/reset-data.sh` | 开发数据重置（只清 jianti 自己的库、桶、redis；需输入 `RESET`） |

构建上下文是仓库根，`/.dockerignore` 是「先排除一切、再放行 `backend/` `frontend/` `deploy/`」的允许列表。

## 服务与端口

| 服务 | 镜像/构建 | 宿主端口 | 说明 |
|---|---|---|---|
| `redis` | `redis:7-alpine` | 127.0.0.1:16379 | compose 自己的独立实例，不复用宿主 6379 |
| `api` | `deploy/api.Dockerfile`（`target: api`） | 不发布，经 web(nginx) | 容器内 8080 |
| `worker` | `deploy/api.Dockerfile`（`target: worker`） | 不发布 | arq，`jianti_worker.settings.WorkerSettings`（08） |
| `grading-worker` | `deploy/api.Dockerfile`（`target: worker`） | 不发布 | arq，`jianti_worker.grading_settings.GradingWorkerSettings`（13，队列 `jianti:grade`；compose 里覆盖 `command` 与 `healthcheck`，同样 `stop_grace_period: 120s`） |
| `web` | `deploy/web.Dockerfile` | 80 | nginx + 三个 SPA 构建产物，一个镜像 |
| ~~postgres~~ | 复用宿主 18.6 | 已有 5432 | 见 `scripts/init-host-postgres.sql` |
| ~~minio~~ | 复用宿主 `C:\minio.exe` | 已有 9000/9001 | 见 `scripts/init-minio.sh` |
| ~~casdoor~~ | 运维方自己的外部实例 | 用户自行提供 | 见 `docs/rebuild/03` §五 |

> 上表是**开发**栈；生产叠加层把 postgres / minio / casdoor 补回 compose 并加 caddy。

容器访问宿主服务统一走 `host.docker.internal`（`extra_hosts: host-gateway`）。

## Nginx 路由分发

`web` 服务把 nginx 与三个 SPA 的构建产物一起烤进同一个镜像（不是分开的
`web`+`nginx` 两个服务——那样会有「资源更新了但没生效」的卷同步陷阱）。

| 路径 | 去向 |
|---|---|
| `/api/*` | api:8080（FastAPI，`root_path="/api"` 接住前缀） |
| `/student/*` | student SPA |
| `/admin/*` | admin SPA |
| `/html/` | 产品介绍页（静态，源码在 `frontend/landing/`，`web.Dockerfile` 直接拷进镜像；`^~` 压过一年强缓存的扩展名正则，用 1 小时短缓存，因为截图文件名没有内容哈希） |
| `/*` | teacher SPA（含 OIDC 回调 `/auth/callback`） |

**⚠️ 这里没有 `/auth/*` → casdoor，也没有 `/files/*` → minio**，两条都是
执行时发现文档原方案技术上不可行、已改路线：

1. **Casdoor 不能挂路径前缀**：它的前端把 `ServerUrl` 写死成空串，所有接口
   调用都是同源相对的 `/api/...`，挂到 `/auth/` 下会被这份 nginx 配置路由到
   FastAPI，登录页直接报错。且 `/auth/callback` 本来就是 teacher SPA 自己的
   OIDC 回调路由，两者本就不能共用前缀。Casdoor 现在跑在你自己的服务器上，
   本就不属于这份 nginx 配置管的范围。
2. **MinIO 不能挂路径前缀代理**：预签名 URL 的 SigV4 签名覆盖 host 与完整
   path，剥前缀会让签名失效，保留前缀会让 MinIO 把前缀当成桶名解析，两种
   都过不去。MinIO 同样复用宿主实例，浏览器直连
   `http://localhost:9000`（`S3_PUBLIC_ENDPOINT`）。

**SSE 必须关缓冲**，否则识题进度会被攒住（`conf.d/jianti.conf` 里 `/api/` 块）：

```nginx
location ^~ /api/ {
    proxy_buffering off;        # 不关就收不到实时进度
    proxy_request_buffering off;
    proxy_cache off;
    proxy_read_timeout 3600s;   # 识题可能跑几分钟
    proxy_http_version 1.1;
    proxy_set_header Connection "";
    proxy_set_header Accept-Encoding "";   # 防止后端把 SSE 压缩攒住
}
```

## 容易踩的坑

**1. `S3_ENDPOINT` 与 `S3_PUBLIC_ENDPOINT` 必须分开**
容器内部用 `host.docker.internal` 访问宿主 MinIO；预签名 URL 要给浏览器用，
必须是浏览器能解析的地址（这台机器上恰好都是 `localhost:9000`，但概念上
仍是两个独立的量）。

**2. Casdoor 一个应用只能属于一个 organization**
`Application.Organization` 是单值字段，没有跨组织复用机制（`isShared` 依赖
`built-in` 组织和一个未文档化的 client_id 拼接约定，不采用）。管理后台要
同时接受 `jianti-biz`（学校管理员）与 `jianti-ops`（平台运营）登录，因此是
**四个应用**（`jianti-teacher` / `jianti-student` / `jianti-admin` /
`jianti-admin-ops`），不是三个；回调地址相同，登录页给两个入口。

**3. Casdoor 自助注册的跨池漏洞**
`Signup()` 的 `application` 与 `organization` 都取自请求体，且不校验两者
本来是不是一对；唯一的闸门 `enableSignUp` 是应用级的，组织级没有对应字段。
Casdoor 启动时会先建出 `admin/app-built-in`（默认 `enableSignUp: true`）。
**只关自己的四个应用不够**——必须去你自己 Casdoor 实例的管理界面里，手工
把 `app-built-in` 也设为 `enableSignUp: false`。这一步不由本仓库的任何
脚本或配置文件代劳（Casdoor 不再由本项目部署），**必须自己独立验证**，
不能假定它已经是关闭的。验收要直接测试这条跨池路径（拿 `app-built-in`
配 `organization=jianti-ops` 发注册请求，期望被拒），而不能只测「用
`jianti-admin-ops` 自己的注册表单」——那条从来不是真正的攻击面。完整
步骤见 `docs/rebuild/03`「五、Casdoor 初始化」。

**4. `worker` 需要 `stop_grace_period: 120s`**
识题任务持有 90 秒租约，粗暴 kill 会让任务卡到租约过期才被接管；`docker-compose.yml`
已经这样配置，且必须**严格大于** `WorkerSettings.job_completion_wait`
（`app_settings.extraction_shutdown_wait_seconds`，默认 100 秒）——否则 arq 自己的
SIGTERM 收尾窗口都还没走完，compose 就先送了 SIGKILL，`jianti_worker.lifecycle.
on_shutdown` 主动释放租约的代码根本来不及跑。`api`/`worker` 两个服务共用同一份
`deploy/api.Dockerfile`（多阶段，分别 `target: api`/`target: worker`）——两者的区别
只在 `HEALTHCHECK` 与 `CMD`：worker 没有 HTTP 面，健康检查复用 arq 自带的
`arq --check jianti_worker.settings.WorkerSettings`（读 Redis 里的心跳 sentinel），
不是 `curl /healthz`。

**5. 所有环境变量必须在 `deploy/.env.example` 里声明**
代码里禁止出现未声明的 `os.getenv`。核对方式：

```bash
diff <(grep -oE '^[A-Z][A-Z0-9_]*' deploy/.env.example | sort -u) \
     <(cd backend && uv run python -c \
       "from jianti_core.config import Settings; print(chr(10).join(sorted(k.upper() for k in Settings.model_fields)))")
```

**6. `CASDOOR_MGMT_CLIENT_ID` / `CASDOOR_MGMT_CLIENT_SECRET`（阶段 14，可选）**
后端建号（邀请教师、名册带账号导入）与停用同步 `isForbidden` 要调 Casdoor 管理 API。
在你自己的 Casdoor 里**另建一个应用**（不要复用四个登录应用），赋予管理 `jianti-biz`
组织用户的权限（admin API），把它的 Client ID / Secret 填进这两个变量。两者留空 =
未配置，相关接口返回 503 `casdoor_admin_unavailable`，**不会静默降级**（依赖它的功能：新租户初始管理员、邀请教师、名册「带账号」导入、用户停用同步 `isForbidden`）。
具体权限项与 API 语义以你 Casdoor 版本为准，**尚未对真实实例验证**（见 `docs/rebuild/14` 执行记录）。后端只连
`CASDOOR_ENDPOINT`（不接受任何用户提供的地址）。密钥按 Casdoor 约定放在请求 query
里，所以 `jianti_core.logging` 对 `httpx`/`httpcore` 日志与 JSON 日志都做了
`clientSecret=…` 脱敏；排障时也不要把带 query 的请求 URL 贴出去。

## MinIO bucket

| Bucket | 用途 | 策略 |
|---|---|---|
| `jianti-documents` | 原卷、页面图、裁剪图 | **私有**，只走预签名 URL |
| `jianti-public` | 公共题库题图 | 只读公开 |
| `jianti-uploads` | 学生答题卡照片 | **私有** |

对象 key 规则见 `backend/packages/jianti-domains/src/jianti_domains/storage_keys.py`（含路径穿越防护）。
由 `scripts/init-minio.sh` 创建，只碰 `jianti-*` 前缀，不触碰宿主 MinIO 实例
上其他项目的桶。

## 生产环境要点

- 域名：`APP_DOMAIN`（教师端 `/`、学生端 `/student/`、管理端 `/admin/`、API `/api/`）、`AUTH_DOMAIN`（Casdoor，
  必须独占域名，不能挂子路径）、`S3_DOMAIN`（MinIO，预签名 URL 里会出现它，浏览器直连，必须 HTTPS）。
- `.env.production.example` 里 `COMPOSE_FILE=docker-compose.yml:docker-compose.prod.yml`，所以在 `deploy/` 下直接
  `docker compose ...` 即叠加两个文件；`ENVIRONMENT=production`。
- 只有 80/443（含 UDP 443）对公网开放；postgres（127.0.0.1:5432）、minio（127.0.0.1:9000/9001）、redis 只绑本机
  或不发布，控制台走 SSH 隧道。
- Caddy 刻意不 `depends_on` web/casdoor/minio：首次部署要先靠它拿证书才能进 Casdoor 创建应用，那时 api/web
  还缺凭据起不来；上游未起只会 502，不阻止 Caddy 启动。证书存在 `caddydata` 卷，不要删（有签发速率限制）。
- `flush_interval -1` + 3600s 读写超时保证 SSE 识题进度不被缓冲；上传体积上限：应用 110MB、S3 200MB。
- Casdoor 镜像固定版本（`casbin/casdoor:3.164.0`），`origin` 必须与 `.env` 的 `CASDOOR_ISSUER` 逐字一致（JWT `iss`）。
- postgres/minio 的密码只在首次启动写进数据卷，之后改 `.env` 不会生效；`MODEL_KEY_ENCRYPTION_SECRET` 上线后不能改。
- 更新版本：`git pull` → `docker compose build` → `docker compose run --rm api alembic upgrade head` → `docker compose up -d`；
  备份 = `pg_dump`（jianti + casdoor）+ MinIO 数据卷 + `.env`。逐步命令见手册第四节。

## 首次启动前的手动步骤（开发机）

需要宿主 PostgreSQL 超级用户密码与宿主 MinIO root 凭据——这两个是这台机器上
已经存在的凭据，不应该由 Claude 代为获取或代为输入：

```bash
# 1. 建 jianti 库和角色（会提示输入宿主 PG 超级用户密码）
psql -h localhost -U postgres -d postgres \
     -v jianti_pw='<与 deploy/.env 的 POSTGRES_PASSWORD 一致>' \
     -f deploy/scripts/init-host-postgres.sql

# 2. 把宿主 MinIO 的 root 凭据填进 deploy/.env 的
#    MINIO_ROOT_USER / MINIO_ROOT_PASSWORD，然后建三个桶
cd deploy && set -a && source .env && set +a && ./scripts/init-minio.sh

# 3. 在你自己的 Casdoor 实例上创建两个 organization、四个 application，
#    把生成的 client_id/secret 等填进 deploy/.env
#    （完整步骤见 docs/rebuild/03「五、Casdoor 初始化」）
```

## 常用命令

```bash
cd deploy
docker compose up -d --build
docker compose ps                       # redis / api / worker / web 全部 healthy
docker compose logs -f api
docker compose run --rm api alembic upgrade head                 # 迁移（阶段 14 起到 0021）
docker compose run --rm api jianti-admin seed-paper-presets       # 迁移后跑一次：组卷预设 v1 播种（幂等）
docker compose run --rm api jianti-admin purge-tenants            # 软删除满 90 天的租户：默认只演练；确认后加 --apply --yes，再跑 gc-objects
set -a && source .env && set +a && ./scripts/healthcheck.sh   # 自动跑一遍验收清单里能自动化的部分
./scripts/reset-data.sh                 # 清空 jianti 应用数据（开发用，需输入 RESET 确认）
```
