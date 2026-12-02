\getenv database_password WESHIRT_DATABASE_PASSWORD
CREATE ROLE anon NOLOGIN;
CREATE ROLE authenticated NOLOGIN;
CREATE ROLE service_role NOLOGIN;
CREATE ROLE weshirt_app WITH LOGIN PASSWORD :'database_password' NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
GRANT service_role TO weshirt_app;
REVOKE CONNECT, TEMP ON DATABASE :"DBNAME" FROM PUBLIC;
GRANT CONNECT ON DATABASE :"DBNAME" TO weshirt_app;
REVOKE CREATE ON SCHEMA public FROM PUBLIC;
-- The existing RPCs check this claim and actual privileges. Set it only for
-- the application connection in this database.
ALTER ROLE weshirt_app IN DATABASE :"DBNAME" SET "request.jwt.claims" = '{"role":"service_role"}';
\ir ../../../cloudbase/migrations/20261111030000_mobile_atomic_store.sql
\ir ../../../cloudbase/migrations/20261128134500_site_store.sql
\ir ../../../cloudbase/migrations/20261128160000_site_store_chunks.sql
\ir ../../../cloudbase/migrations/20261129010000_site_store_get_many.sql
