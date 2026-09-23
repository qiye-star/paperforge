#!/usr/bin/env bash
# 一键重置开发数据（docs/rebuild/03 第七节）。
#
# ⚠️ 与文档原版不同：数据现在分别落在【宿主】PostgreSQL / MinIO 和【容器】
# Redis 里，不能再用 `docker compose down -v` 一把梭——那既清不掉宿主上的
# 数据，也没有必要清掉本项目之外、同一个宿主实例上其他项目的数据。
# Casdoor 使用你自己独立部署的实例，本脚本完全不碰它。
# 本脚本只精确地清 jianti 自己的东西：
#   1. jianti 库：DROP 后重建
#   2. jianti-* 三个桶：逐个清空对象，不清桶本身，不碰其他项目的桶
#   3. 本项目的 redis 容器：FLUSHDB
#   4. alembic：检测到 backend/alembic.ini 才跑，现在还没有（04 阶段才有）
set -euo pipefail

read -rp "这会删除 jianti 应用数据库与三个 jianti-* 桶里的全部对象，输入 RESET 确认: " ok
[[ "$ok" == "RESET" ]] || { echo "已取消"; exit 1; }

: "${POSTGRES_PASSWORD:?未设置 POSTGRES_PASSWORD}"
: "${MINIO_ROOT_USER:?未设置 MINIO_ROOT_USER}"
: "${MINIO_ROOT_PASSWORD:?未设置 MINIO_ROOT_PASSWORD}"
: "${S3_ENDPOINT:=http://localhost:9000}"

echo "[reset] 重建 jianti 数据库……"
PGPASSWORD="$POSTGRES_PASSWORD" psql -h localhost -U jianti -d postgres \
    -c "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname='jianti' AND pid<>pg_backend_pid();" \
    >/dev/null 2>&1 || true
# jianti 角色对自己的库有 OWNER 权限，但 DROP/CREATE DATABASE 需要
# CREATEDB 或走超级用户；本地场景下退化为「清空 public schema」而不是
# 真的 DROP DATABASE，避免脚本对角色权限有额外要求。
PGPASSWORD="$POSTGRES_PASSWORD" psql -h localhost -U jianti -d jianti \
    -c "DROP SCHEMA public CASCADE; CREATE SCHEMA public;"
echo "[reset] jianti 数据库已清空"

echo "[reset] 清空三个 jianti-* 桶的对象（保留桶本身）……"
ALIAS="jianti-local"
mc alias set "$ALIAS" "$S3_ENDPOINT" "$MINIO_ROOT_USER" "$MINIO_ROOT_PASSWORD" >/dev/null
for bucket in jianti-documents jianti-public jianti-uploads; do
    if mc ls "$ALIAS/$bucket" >/dev/null 2>&1; then
        mc rm --recursive --force "$ALIAS/$bucket" >/dev/null
        echo "[reset] 已清空: $bucket"
    else
        echo "[reset] 桶不存在，跳过: $bucket（先跑一次 init-minio.sh）"
    fi
done

echo "[reset] FLUSHDB 本项目的 redis 容器……"
docker compose exec -T redis redis-cli FLUSHDB

if [[ -f "../backend/alembic.ini" ]]; then
    echo "[reset] 检测到 alembic.ini，执行迁移……"
    docker compose run --rm api alembic upgrade head
else
    echo "[reset] backend/alembic.ini 尚不存在（docs/rebuild/04 阶段才有），跳过迁移"
fi

echo "[reset] 完成"
