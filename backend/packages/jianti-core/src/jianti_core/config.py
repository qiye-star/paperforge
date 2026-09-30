"""应用配置。所有环境变量必须在此声明，并同步进 deploy/.env.example（见 docs/rebuild/03）。

字段名到环境变量名的映射由 pydantic-settings 自动完成（蛇形转大写，如
``database_url`` ← ``DATABASE_URL``），禁止在别处裸用 ``os.getenv``。

密码/密钥类字段一律用 ``SecretStr``：日志、异常回溯、Pydantic 的 ``repr``
都不会把明文印出来，读取真实值要显式 ``.get_secret_value()``。
"""

from pydantic import Field, SecretStr
from pydantic_settings import BaseSettings, SettingsConfigDict


class Settings(BaseSettings):
    model_config = SettingsConfigDict(env_file=".env", extra="ignore")

    # ── 运行环境 ───────────────────────────────────
    environment: str = "local"
    log_level: str = "INFO"

    # ── 数据库 ────────────────────────────────────
    # 本阶段（docs/rebuild/03）复用宿主已有的 PostgreSQL，不在 compose 里起
    # postgres 容器；DATABASE_URL 直接指向 host.docker.internal。
    postgres_password: SecretStr = SecretStr("change-me")
    database_url: str = "postgresql+asyncpg://jianti:change-me@localhost:5432/jianti"

    # ── Redis / 任务队列 ──────────────────────────
    redis_url: str = "redis://localhost:6379/0"

    # ── 对象存储 ──────────────────────────────────
    # 同样复用宿主已有的 MinIO 实例；S3_ENDPOINT 供服务端 SDK 用，
    # S3_PUBLIC_ENDPOINT 是预签名 URL 里要出现的、浏览器能解析的地址。
    minio_root_user: str = "jianti"
    minio_root_password: SecretStr = SecretStr("change-me")
    s3_endpoint: str = "http://localhost:9000"
    s3_public_endpoint: str = "http://localhost:9000"
    s3_bucket_documents: str = "jianti-documents"
    s3_bucket_public: str = "jianti-public"
    s3_bucket_uploads: str = "jianti-uploads"
    # root 凭据（上面两个）只给 scripts/init-minio.sh 一次性建桶用；应用运行时走一个
    # 专门开的 service account（同一个脚本用 `mc admin user svcacct add` 建好），这三个
    # 才是 jianti_adapters.storage 实际认证用的值。刻意不给 access/secret key 设非空默认值——
    # 空值在 MinioStorage 构造时会大声失败，比一个能跑但签发无效 URL 的默认值好排查得多。
    s3_access_key: str = ""
    s3_secret_key: SecretStr = SecretStr("")
    s3_region: str = "us-east-1"

    # ── 认证 ─────────────────────────────────────
    # CASDOOR_ENDPOINT 是服务间调用（token 内省等）用的地址；
    # CASDOOR_PUBLIC_ENDPOINT 是浏览器跳转登录页用的地址。
    # 本阶段 Casdoor 单独映射宿主端口，不走 nginx（见 docs/rebuild/03 的
    # 「Casdoor 暴露方式」修正记录）。
    casdoor_endpoint: str = "http://localhost:18100"
    casdoor_public_endpoint: str = "http://localhost:18100"
    casdoor_org_biz: str = "jianti-biz"
    casdoor_org_ops: str = "jianti-ops"
    casdoor_client_id_teacher: str = ""
    casdoor_client_secret_teacher: SecretStr = SecretStr("")
    casdoor_client_id_student: str = ""
    casdoor_client_secret_student: SecretStr = SecretStr("")
    casdoor_client_id_admin: str = ""
    casdoor_client_secret_admin: SecretStr = SecretStr("")
    # Casdoor 一个 application 只能属于一个 organization，管理后台要同时接受
    # jianti-biz（学校管理员）与 jianti-ops（平台运营）登录，因此拆成两个
    # 应用、两个登录入口，而不是一个应用挂两个 organization（见执行记录）。
    casdoor_client_id_admin_ops: str = ""
    casdoor_client_secret_admin_ops: SecretStr = SecretStr("")
    # 阶段 14 A4：Casdoor 管理 API 凭据——一个在 Casdoor 里专门建的应用（需有管理用户的权限），
    # 只用来建号/查号/停用账号，不参与登录，所以不进 ``casdoor_allowed_audiences``。
    # 留空 = 未配置：邀请等需要建号的操作返回 503 ``casdoor_admin_unavailable``，不静默降级。
    casdoor_mgmt_client_id: str | None = None
    casdoor_mgmt_client_secret: SecretStr | None = None
    # JWT 的 iss claim。由 compose 里 casdoor 的 ``origin`` 环境变量决定，两者必须**逐字**一致，
    # 否则强校验 iss 会把所有 token 判为无效（docs/rebuild/05 风险 R2 的防线之一）。
    # 它不等于 CASDOOR_ENDPOINT：后者是服务间调用地址，容器内可能是 http://casdoor:8000。
    casdoor_issuer: str = "http://localhost:18100"
    # JWKS 缓存 TTL。太短会把 Casdoor 打成每请求一拉（可用性与性能问题），太长会让证书轮换
    # 迟迟不生效；kid 未命中时无论如何都会强制刷新一次，所以 10 分钟是安全的。
    jwks_cache_ttl_seconds: int = 600

    @property
    def casdoor_allowed_audiences(self) -> tuple[str, ...]:
        """aud 白名单 = 四个 application 的 clientId（Casdoor 把签发应用的 clientId 放进 aud）。

        **刻意做成 property 而不是配置字段**：它完全由上面四个 client id 决定，做成字段就多了一个
        能和它们不一致的环境变量。另外 deploy/CLAUDE.md 坑#5 那条
        ``.env.example`` ↔ ``Settings.model_fields`` 的 diff 校验只看字段，property 不会被算进去。
        """
        return tuple(
            client_id
            for client_id in (
                self.casdoor_client_id_teacher,
                self.casdoor_client_id_student,
                self.casdoor_client_id_admin,
                self.casdoor_client_id_admin_ops,
            )
            if client_id
        )

    # ── 密钥 ─────────────────────────────────────
    # 用于加密租户自带的模型 API Key。算法与旧系统一致：
    # AES-GCM，密钥 = SHA-256(secret)（见 lib/secret-box.ts）。
    model_key_encryption_secret: SecretStr = SecretStr("")

    # 模型目录（models.dev 快照，美元价）换算成人民币参考价预填时用的汇率（docs/rebuild/10c §2.2）。
    # 只影响预填，不影响计费——计费用的是配置里保存的人民币单价快照。
    model_catalog_usd_to_cny_rate: float = Field(7.2, gt=0)

    # ── 应用 ─────────────────────────────────────
    app_base_url: str = "http://localhost"
    extraction_default_concurrency: int = 2
    extraction_lease_seconds: int = 90
    extraction_heartbeat_seconds: int = 25
    extraction_max_attempts: int = 8
    #: 流事件异常触发熔断的阈值。供应商抖动时运维需要临时放宽。
    extraction_circuit_threshold: int = 3
    #: 单个 worker 进程内并发处理的任务上限。整卷请求体可达 120MB，与「按租户并发」正交。
    extraction_worker_max_jobs: int = 4
    #: 单跳调度的信号量上限。防止大租户独占队列。
    extraction_dispatch_fanout: int = 64
    #: worker 优雅关闭的最长等待秒数。必须严格小于 compose 的 ``stop_grace_period: 120s``。
    extraction_shutdown_wait_seconds: int = 100
    #: 08b 第二阶段：清单驱动核实协议的总开关，**默认打开**。打开时 `assemble_extraction_
    #: request` 在路径 A 有可用解析结果时改用 `VERIFY_SYSTEM_PROMPT`（视觉逐条核实
    #: 已知清单，而不是整卷自行分节、自报总数）；关闭时（或路径 A 结果不可用/被服务端
    #: 降级复核判定不可信）行为与 08 阶段完全一致。旧协议永久保留，这个开关只决定
    #: 走哪一条，不删除、不替换任何现有代码路径。
    #:
    #: 默认值在 10 阶段验收时从 False 改为 True：08b 的验收门「文字层完好的卷 both_agree
    #: ≥ 60%」是在打开这个开关的前提下测出来的；旧协议按「节名 + 题号」事后配对，两路各自
    #: 给节起名（「英语部分」对「第一部分 英语选择题」）时一题都配不上，真实卷实测 0%。
    extraction_verify_protocol_enabled: bool = True
    #: docs/rebuild/10d §四（决策 27）：识题成功后是否再跑一次「学科判定 + 标签分类」纯文本调用。
    #: 失败不影响识题结果；关掉即回滚到「节学科只来自路径 A、题目没有自动标签」。
    extraction_classification_enabled: bool = True
    #: docs/plan/13 R6：批改队列（``jianti:grade``、独立 worker 服务 ``grading-worker``）的六个参数，
    #: 与识题队列各自独立——批改失败不暂停识题。默认并发 4 是新租户
    #: ``tenant_settings.grading_concurrency`` 的初值；单题批改是一次小请求，
    #: 租约 120 秒 / 心跳 30 秒足够；连续 3 次运行失败熔断本租户批改队列；
    #: 关闭等待必须严格小于 compose 的 ``stop_grace_period: 120s``（与识题同一条约束）。
    grading_default_concurrency: int = 4
    grading_lease_seconds: int = 120
    grading_heartbeat_seconds: int = 30
    grading_circuit_threshold: int = 3
    grading_worker_max_jobs: int = 4
    grading_shutdown_wait_seconds: int = 100


settings = Settings()
