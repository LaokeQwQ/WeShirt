#!/bin/sh
set -eu

: "${WESHIRT_DATABASE_PASSWORD:?WESHIRT_DATABASE_PASSWORD is required}"

psql -X --set=ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname "$POSTGRES_DB" \
  --single-transaction --file=/weshirt/tools/vps/postgres/bootstrap.sql
