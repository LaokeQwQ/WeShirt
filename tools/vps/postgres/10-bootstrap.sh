#!/bin/sh
set -eu

: "${WESHIRT_DATABASE_PASSWORD:?WESHIRT_DATABASE_PASSWORD is required}"

psql -X --set=ON_ERROR_STOP=1 --set=database="$POSTGRES_DB" \
  --username "$POSTGRES_USER" --dbname "$POSTGRES_DB" --single-transaction --file=- <<'SQL'
\getenv database_password WESHIRT_DATABASE_PASSWORD
CREATE ROLE anon NOLOGIN;
CREATE ROLE authenticated NOLOGIN;
CREATE ROLE service_role NOLOGIN;
CREATE ROLE weshirt_app WITH LOGIN PASSWORD :'database_password' NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
GRANT service_role TO weshirt_app;
REVOKE CONNECT, TEMP ON DATABASE :"database" FROM PUBLIC;
GRANT CONNECT ON DATABASE :"database" TO weshirt_app;
REVOKE CREATE ON SCHEMA public FROM PUBLIC;
-- The existing CloudBase RPCs check both this role claim and actual SQL privileges.
-- It is just a per-database setting on the isolated application login.
ALTER ROLE weshirt_app IN DATABASE :"database" SET "request.jwt.claims" = '{"role":"service_role"}';
\i /weshirt-migrations/20261111030000_mobile_atomic_store.sql
\i /weshirt-migrations/20261128134500_site_store.sql
\i /weshirt-migrations/20261128160000_site_store_chunks.sql
\i /weshirt-migrations/20261129010000_site_store_get_many.sql
SQL
