-- 在宿主 PostgreSQL（18.6）上建 jianti 库与角色（含测试库）。
-- 手动跑一次即可，不进 docker compose 的自动化流程——因为它需要宿主 PG
-- 的超级用户身份，而超级用户密码不应该出现在 deploy/.env 里。
--
-- 用法（在宿主机执行，会提示输入超级用户密码）：
--   psql -h localhost -U postgres -d postgres -v jianti_pw='change-me' \
--        -f deploy/scripts/init-host-postgres.sql
-- 密码要和 deploy/.env 里的 POSTGRES_PASSWORD 一致。
--
-- Casdoor 用你自己独立部署的实例，它的数据库不归本项目管理，
-- 见 docs/rebuild/03「五、Casdoor 初始化」。

\set ON_ERROR_STOP on

SELECT 'CREATE ROLE jianti LOGIN' WHERE NOT EXISTS (
    SELECT FROM pg_roles WHERE rolname = 'jianti'
)\gexec
ALTER ROLE jianti WITH LOGIN PASSWORD :'jianti_pw';

SELECT 'CREATE DATABASE jianti OWNER jianti ENCODING ''UTF8''' WHERE NOT EXISTS (
    SELECT FROM pg_database WHERE datname = 'jianti'
)\gexec

-- jianti_test / jianti_test_ddl：docs/rebuild/04 的集成测试库。
-- jianti_test 是主测试库（跑触发器/约束/视图测试），jianti_test_ddl 只给
-- downgrade/upgrade 往返测试用，避免频繁重置弄脏 jianti_test 里其他测试的数据。
SELECT 'CREATE DATABASE jianti_test OWNER jianti ENCODING ''UTF8''' WHERE NOT EXISTS (
    SELECT FROM pg_database WHERE datname = 'jianti_test'
)\gexec

SELECT 'CREATE DATABASE jianti_test_ddl OWNER jianti ENCODING ''UTF8''' WHERE NOT EXISTS (
    SELECT FROM pg_database WHERE datname = 'jianti_test_ddl'
)\gexec

REVOKE CONNECT ON DATABASE jianti          FROM PUBLIC;
REVOKE CONNECT ON DATABASE jianti_test     FROM PUBLIC;
REVOKE CONNECT ON DATABASE jianti_test_ddl FROM PUBLIC;
GRANT  CONNECT ON DATABASE jianti          TO jianti;
GRANT  CONNECT ON DATABASE jianti_test     TO jianti;
GRANT  CONNECT ON DATABASE jianti_test_ddl TO jianti;

\connect jianti
ALTER SCHEMA public OWNER TO jianti;
GRANT ALL ON SCHEMA public TO jianti;

\connect jianti_test
ALTER SCHEMA public OWNER TO jianti;
GRANT ALL ON SCHEMA public TO jianti;

\connect jianti_test_ddl
ALTER SCHEMA public OWNER TO jianti;
GRANT ALL ON SCHEMA public TO jianti;

\echo '[init-host-postgres] jianti / jianti_test / jianti_test_ddl 已就绪'
