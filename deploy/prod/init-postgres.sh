#!/bin/sh
# 首次启动（数据目录为空）时由 postgres 镜像自动执行一次：
# 建 jianti 应用库 + 角色，以及 Casdoor 自己的库 + 角色。
# 密码来自 docker-compose.prod.yml 传入的环境变量；改密码请用 ALTER ROLE，不要重跑本脚本。
set -eu

psql -v ON_ERROR_STOP=1 -U postgres -d postgres <<SQL
CREATE ROLE jianti LOGIN PASSWORD '${JIANTI_DB_PASSWORD}';
CREATE DATABASE jianti OWNER jianti ENCODING 'UTF8';
CREATE ROLE casdoor LOGIN PASSWORD '${CASDOOR_DB_PASSWORD}';
CREATE DATABASE casdoor OWNER casdoor ENCODING 'UTF8';
SQL
