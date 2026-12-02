FROM postgres:17-bookworm

COPY cloudbase/migrations/*.sql /weshirt/cloudbase/migrations/
COPY tools/vps/postgres/bootstrap.sql /weshirt/tools/vps/postgres/
COPY --chmod=0755 tools/vps/postgres/10-bootstrap.sh /docker-entrypoint-initdb.d/
