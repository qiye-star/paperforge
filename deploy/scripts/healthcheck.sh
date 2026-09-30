#!/usr/bin/env bash
# 一次性跑完 docs/rebuild/03 验收清单里能自动化的部分，供开发时快速自检。
# 不替代文档里手动实测的几项（跨池自助注册、Casdoor 控制台可访问、预签名 URL 浏览器
# 可达、不影响现有服务）。
#
# 用法：Casdoor 的连通性探测要读 CASDOOR_PUBLIC_ENDPOINT，跑之前先
#   set -a && source .env && set +a && ./scripts/healthcheck.sh
set -uo pipefail

pass=0
fail=0

check() {
    local desc="$1" expect="$2" actual="$3"
    if [[ "$actual" == "$expect" ]]; then
        echo "  [OK]   $desc"
        pass=$((pass + 1))
    else
        echo "  [FAIL] $desc  期望: $expect  实际: $actual"
        fail=$((fail + 1))
    fi
}

echo "== docker compose ps =="
docker compose -f "$(dirname "$0")/../docker-compose.yml" ps

echo ""
echo "== 服务探测 =="
check "redis PONG" "PONG" "$(docker compose exec -T redis redis-cli ping 2>/dev/null | tr -d '\r')"
check "api /healthz 经 nginx" "200" "$(curl -s -o /dev/null -w '%{http_code}' http://localhost/api/healthz)"
check "teacher /" "200" "$(curl -s -o /dev/null -w '%{http_code}' http://localhost/)"
check "student /student/" "200" "$(curl -s -o /dev/null -w '%{http_code}' http://localhost/student/)"
check "admin /admin/" "200" "$(curl -s -o /dev/null -w '%{http_code}' http://localhost/admin/)"
check "深层路径回退不 404" "200" "$(curl -s -o /dev/null -w '%{http_code}' http://localhost/bank/some/deep/path)"

echo ""
echo "== 认证服务连通性（best-effort，不计入通过/失败——Casdoor 由你自己运维）=="
if [[ -n "${CASDOOR_PUBLIC_ENDPOINT:-}" ]]; then
    code="$(curl -s -o /dev/null -w '%{http_code}' "${CASDOOR_PUBLIC_ENDPOINT%/}/.well-known/openid-configuration")"
    if [[ "$code" == "200" ]]; then
        echo "  [OK]   Casdoor OIDC discovery 可达（$CASDOOR_PUBLIC_ENDPOINT）"
    else
        echo "  [WARN] Casdoor OIDC discovery 不可达，状态码: $code（$CASDOOR_PUBLIC_ENDPOINT）"
    fi
else
    echo "  [SKIP] 未设置 CASDOOR_PUBLIC_ENDPOINT，跳过"
fi

echo ""
echo "== 结果：$pass 通过 / $fail 失败 =="
[[ "$fail" -eq 0 ]]
