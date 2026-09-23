#!/usr/bin/env bash
# 在宿主已有的 MinIO 实例上建三个桶并设置访问策略（docs/rebuild/03 第四节）。
#
# 复用宿主 MinIO（本机是 C:\minio.exe），不是自己起的容器；这台机器上还有
# 别的项目的桶，本脚本只碰 jianti-* 前缀，绝不列出/触碰其他桶。
#
# 用法（在宿主机执行，需要 mc 客户端；也可以在容器里用 minio/mc 镜像跑）：
#   MINIO_ROOT_USER=xxx MINIO_ROOT_PASSWORD=xxx ./deploy/scripts/init-minio.sh
set -euo pipefail

: "${MINIO_ROOT_USER:?未设置 MINIO_ROOT_USER}"
: "${MINIO_ROOT_PASSWORD:?未设置 MINIO_ROOT_PASSWORD}"
: "${S3_ENDPOINT:=http://localhost:9000}"

ALIAS="jianti-local"
BUCKETS_PRIVATE=("jianti-documents" "jianti-uploads")
BUCKETS_PUBLIC=("jianti-public")

mc alias set "$ALIAS" "$S3_ENDPOINT" "$MINIO_ROOT_USER" "$MINIO_ROOT_PASSWORD" >/dev/null

for bucket in "${BUCKETS_PRIVATE[@]}" "${BUCKETS_PUBLIC[@]}"; do
    if mc ls "$ALIAS/$bucket" >/dev/null 2>&1; then
        echo "[init-minio] 桶已存在，跳过创建: $bucket"
    else
        mc mb "$ALIAS/$bucket"
        echo "[init-minio] 已创建桶: $bucket"
    fi
done

for bucket in "${BUCKETS_PRIVATE[@]}"; do
    mc anonymous set none "$ALIAS/$bucket"
    echo "[init-minio] 已设为私有（仅预签名 URL 可访问）: $bucket"
done

for bucket in "${BUCKETS_PUBLIC[@]}"; do
    mc anonymous set download "$ALIAS/$bucket"
    echo "[init-minio] 已设为只读公开: $bucket"
done

echo "[init-minio] 完成。当前 jianti-* 桶列表："
mc ls "$ALIAS" | grep -E "jianti-(documents|public|uploads)/" || true

# 应用运行时不用 root 凭据（docs/rebuild/06 §4：deploy/.env.example 明确写了这一条，
# jianti_adapters.storage 从 S3_ACCESS_KEY/S3_SECRET_KEY 读，不是 MINIO_ROOT_*）。
# 这里开一个专用的 service account，凭据只打印在终端，不代为写进任何文件——
# 跟上面 MinIO root、deploy/.env 里 Casdoor client secret 那几行是同一个"手工粘贴"约定。
SVCACCT_NAME="jianti-app"
if mc admin user svcacct info "$ALIAS" "$SVCACCT_NAME" >/dev/null 2>&1; then
    echo "[init-minio] service account 已存在，跳过创建: $SVCACCT_NAME"
    echo "[init-minio] 如需要新凭据，先 mc admin user svcacct rm '$ALIAS' '$SVCACCT_NAME' 再重跑本脚本。"
else
    echo "[init-minio] 正在创建 service account: $SVCACCT_NAME"
    mc admin user svcacct add "$ALIAS" "$MINIO_ROOT_USER" --name "$SVCACCT_NAME"
    echo "[init-minio] 请把上面打印的 Access Key / Secret Key 贴进 deploy/.env 的"
    echo "[init-minio] S3_ACCESS_KEY / S3_SECRET_KEY——这两个值只在这里出现一次，不会被记录到任何日志文件。"
fi
