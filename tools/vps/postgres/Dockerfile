FROM postgres:17-bookworm

COPY cloudbase/migrations/*.sql /weshirt-migrations/
COPY --chmod=0755 tools/vps/postgres/10-bootstrap.sh /docker-entrypoint-initdb.d/
