# deploy/

拣题的容器化部署。详细说明与踩坑见 [`CLAUDE.md`](CLAUDE.md)。

## 开发栈

```bash
cd deploy
cp .env.example .env            # 按注释填写；宿主 PG / MinIO / Casdoor 的初始化见 CLAUDE.md「首次启动前的手动步骤」
docker compose up -d --build    # redis + api + worker + grading-worker + web
docker compose ps
set -a && source .env && set +a && ./scripts/healthcheck.sh
```

浏览器访问 `http://localhost`（教师端 `/`、学生端 `/student/`、管理端 `/admin/`、API `/api/`）。
`./scripts/reset-data.sh` 重置开发数据。

## 生产

```bash
cd deploy
cp .env.production.example .env   # 填好 CHANGE_ME；COMPOSE_FILE 已指向 prod 叠加层
docker compose up -d
```

完整步骤（DNS、Casdoor 应用、MinIO 桶、首次迁移、备份与更新）见
[`docs/deploy/生产部署.md`](../docs/deploy/生产部署.md)。

## 目录

`docker-compose.yml`（开发/基础）· `docker-compose.prod.yml`（生产叠加层）· `api.Dockerfile` · `web.Dockerfile` ·
`nginx/` · `prod/`（Caddyfile、init-postgres.sh）· `scripts/` · `.env.example` · `.env.production.example`
