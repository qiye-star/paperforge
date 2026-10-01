# syntax=docker/dockerfile:1.7
#
# 三个 SPA 统一构建 + Nginx 托管在同一个镜像里。构建上下文是仓库根
# （与 api.Dockerfile 共用一份 .dockerignore）：
#   docker build -f deploy/web.Dockerfile -t jianti-web .
#
# ⚠️ 不单独起一个 web 容器 + nginx 容器两层：静态产物如果分开两个容器，
#    要么共享卷、要么每次重建镜像都要重新同步卷内容，是一个「资源更新了
#    但没生效」的经典陷阱。这里直接把三个构建产物连同 nginx 配置一起
#    烤进 nginx:alpine 镜像，只有一个服务。

# ════════════════════════════ builder ════════════════════════════
FROM node:22-bookworm-slim AS builder

# 不设 NODE_ENV=production：vite / typescript / @vitejs/plugin-react 全在
# devDependencies 里，被剪掉之后构建会报一个不好排查的 "vite: not found"。
ENV CI=true \
    npm_config_update_notifier=false \
    npm_config_fund=false \
    npm_config_audit=false

# corepack 已被 Node 官方标记废弃、且多次因签名校验问题在 CI 里炸过，不用它。
# 版本必须与 frontend/package.json 的 packageManager 字段一致，否则 pnpm 11
# 的 managePackageManagerVersions 会在 install 时再去下载一个不同的版本。
RUN npm install -g pnpm@11.23.0

WORKDIR /build

# ── 只拷「决定依赖图」的文件，最大化 layer 缓存 ──
# pnpm-workspace.yaml 必须先到位：pnpm 11 默认 strictDepBuilds=true，
# esbuild / unrs-resolver 的构建脚本靠这个文件里的 allowBuilds 放行。
COPY frontend/pnpm-workspace.yaml frontend/pnpm-lock.yaml frontend/package.json ./
COPY frontend/apps/teacher/package.json          apps/teacher/package.json
COPY frontend/apps/student/package.json          apps/student/package.json
COPY frontend/apps/admin/package.json            apps/admin/package.json
COPY frontend/packages/ui/package.json           packages/ui/package.json
COPY frontend/packages/api-client/package.json   packages/api-client/package.json
COPY frontend/packages/domain/package.json       packages/domain/package.json

RUN --mount=type=cache,target=/root/.local/share/pnpm/store \
    pnpm install --frozen-lockfile

# ── 再拷源码。放在 install 之后：改业务代码不会让依赖层失效 ──
COPY frontend/ ./

RUN pnpm -r build \
 && test -f apps/teacher/dist/index.html \
 && test -f apps/student/dist/index.html \
 && test -f apps/admin/dist/index.html

# ════════════════════════════ runtime ════════════════════════════
FROM nginx:1.27-alpine AS runtime

# 清掉发行版自带的示例站点和默认 server 块：
# /usr/share/nginx/html/index.html 会和 teacher 的产物打架，
# /etc/nginx/conf.d/default.conf 会抢走 default_server。
RUN rm -rf /usr/share/nginx/html/* /etc/nginx/conf.d/*

COPY --from=builder /build/apps/teacher/dist/  /usr/share/nginx/html/
COPY --from=builder /build/apps/student/dist/  /usr/share/nginx/html/student/
COPY --from=builder /build/apps/admin/dist/    /usr/share/nginx/html/admin/
# 产品介绍页：纯静态（无构建），直接从构建上下文拷进 /html/，nginx 在 /html/ 提供。
COPY frontend/landing/                         /usr/share/nginx/html/html/

COPY deploy/nginx/nginx.conf          /etc/nginx/nginx.conf
COPY deploy/nginx/conf.d/jianti.conf  /etc/nginx/conf.d/jianti.conf

# 构建期自检：upstream 全部走「变量 + resolver」写法，不在解析期做 DNS，
# 所以 api 容器没起来也能让这一步通过。
RUN nginx -t

EXPOSE 80
STOPSIGNAL SIGQUIT
HEALTHCHECK --interval=10s --timeout=3s --start-period=5s --retries=5 \
    CMD wget -qO- http://127.0.0.1/healthz | grep -q ok || exit 1
