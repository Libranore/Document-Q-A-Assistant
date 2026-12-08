#!/bin/sh
# Run in the release directory with COMPOSE_PROJECT_NAME and release secrets set.
set -eu
: "${COMPOSE_PROJECT_NAME:?select a Compose project explicitly}"
[ "$#" = 2 ] || { echo "usage: sh ops/recovery.sh backup|restore ARCHIVE" >&2; exit 2; }
archive=$2
started=$(date +%s)
case "$1" in
  backup)
    umask 077
    tmp=$(mktemp "${archive}.XXXXXX")
    trap 'rm -f -- "$tmp"' EXIT
    docker compose exec -T db pg_dump -U delivery -d delivery -Fc --no-owner --no-acl > "$tmp"
    docker compose exec -T db pg_restore --list < "$tmp" > /dev/null
    # Publish a complete archive without replacing an existing backup.
    ln -T -- "$tmp" "$archive"
    ;;
  restore)
    [ -s "$archive" ] || { echo "missing archive" >&2; exit 1; }
    running=$(docker compose ps --status running -q app)
    [ -z "$running" ] || { echo "restore requires the application to be stopped" >&2; exit 1; }
    docker compose up -d --wait db
    sql="select count(*) from pg_class c join pg_namespace n on n.oid=c.relnamespace
         where left(n.nspname, 3) <> 'pg_' and n.nspname <> 'information_schema'"
    relations=$(docker compose exec -T db psql -XAt -v ON_ERROR_STOP=1 -U delivery -d delivery -c "$sql")
    [ "$relations" = 0 ] || { echo "restore requires an empty target database" >&2; exit 1; }
    docker compose exec -T db pg_restore --single-transaction --exit-on-error --no-owner --no-acl -U delivery -d delivery < "$archive"
    ;;
  *) echo "expected backup or restore" >&2; exit 2 ;;
esac
echo "$1 complete in $(($(date +%s)-started))s"
