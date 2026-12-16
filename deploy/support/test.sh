#!/usr/bin/env bash
# Destructive only to uniquely created synthetic volumes. No port publication.
set -euo pipefail
service=${1:?postgres or redis}
candidate=${2:?local image}
case "$service" in
  postgres)
    previous=mirror.gcr.io/library/postgres:16-alpine@sha256:0cefaabd882e42bcb2a2f3dc56d3ce4770560ba62fd7f197f1a2e008fd5731ab
    uid=70
    ;;
  redis)
    previous=mirror.gcr.io/library/redis:7.4-alpine@sha256:8da19c7399dca900c6822a1cf30f9d2285585e2c4b457ff4095b0f4500054d3f
    uid=999
    ;;
  *) exit 2 ;;
esac
docker image inspect "$candidate" >/dev/null
docker image inspect "$previous" >/dev/null 2>&1 || docker pull "$previous"
tmp=$(mktemp -d)
cid=
volumes=()
cleanup() {
  if [[ -n $cid ]]; then docker rm -fv "$cid" >/dev/null; fi
  for volume in "${volumes[@]}"; do docker volume rm "$volume" >/dev/null; done
  rm -rf "$tmp"
}
trap cleanup EXIT
stop() {
  docker stop -t 45 "$cid" >/dev/null
  test "$(docker inspect -f '{{.State.ExitCode}}' "$cid")" = 0
  docker rm -v "$cid" >/dev/null
  cid=
}
run() {
  cid=$(docker run -d --network none --pull=never "$@")
  for _ in {1..90}; do
    if docker exec "$cid" sh -ec "grep -Eq '^Uid:[[:space:]]+$uid[[:space:]]+$uid[[:space:]]+$uid[[:space:]]+$uid$' /proc/1/status" 2>/dev/null; then
      if [[ $service == postgres ]]; then
        if docker exec "$cid" pg_isready -q -h 127.0.0.1 -U chattermost_app -d chattermost; then return; fi
      elif [[ $(docker exec "$cid" redis-cli ping) == PONG ]]; then
        return
      fi
    fi
    [[ $(docker inspect -f '{{.State.Running}}' "$cid") == true ]] || break
    sleep 1
  done
  echo "$service did not become ready under the expected unprivileged account" >&2
  exit 1
}
sql() {
  docker exec "$cid" sh -ec 'export PGPASSWORD=$(cat /run/secrets/postgres_password)
    exec psql -h 127.0.0.1 -U chattermost_app -d chattermost -XAtq -v ON_ERROR_STOP=1 -c "$1"' sh "$1"
}
if [[ $service == postgres ]]; then
  openssl rand -hex 32 > "$tmp/password"
  chmod 444 "$tmp/password"
  pg=(-e POSTGRES_DB=chattermost -e POSTGRES_USER=chattermost_app
      -e POSTGRES_PASSWORD_FILE=/run/secrets/postgres_password
      -v "$tmp/password:/run/secrets/postgres_password:ro")
  docker run --rm --network none --entrypoint sh "$candidate" -ec '
    test "$PGDATA" = /var/lib/postgresql/data
    test ! -e /usr/local/bin/gosu
    test "$(postgres --version)" = "postgres (PostgreSQL) 16.16"
    test "$(/sbin/su-exec postgres id -u)" = 70'
  for first in "$candidate" "$previous"; do
    volume=$(docker volume create)
    volumes+=("$volume")
    data="$volume:/var/lib/postgresql/data"
    run "${pg[@]}" -v "$data" "$first"
    sql "CREATE TABLE proof (id integer PRIMARY KEY, value text); INSERT INTO proof VALUES (1, 'before');"
    stop
    run "${pg[@]}" -v "$data" "$candidate"
    test "$(sql 'SHOW server_version_num')" = 160016
    test "$(sql 'SELECT value FROM proof WHERE id=1')" = before
    sql "INSERT INTO proof VALUES (2, 'after');"
    docker exec "$cid" pg_dump -U chattermost_app -d chattermost -Fc -Z zstd -f /tmp/proof.dump
    sql 'DROP TABLE proof'
    docker exec "$cid" pg_restore -U chattermost_app -d chattermost -e /tmp/proof.dump
    test "$(sql 'SELECT count(*) FROM proof')" = 2
    stop
    run "${pg[@]}" -v "$data" "$first"
    test "$(sql 'SELECT value FROM proof ORDER BY id')" = $'before\nafter'
    stop
  done
else
  # Exercise both the default root-to-redis handoff and restricted Compose mode.
  run "$candidate"
  stop
  for image in "$previous" "$candidate"; do
    run --user redis --read-only --tmpfs /data:uid=999,gid=999,mode=700 \
      --tmpfs /tmp:mode=1777 --cap-drop ALL --security-opt no-new-privileges:true \
      "$image" redis-server --save '' --appendonly no
    test "$(docker exec "$cid" redis-cli SET proof synthetic)" = OK
    test "$(docker exec "$cid" redis-cli GET proof)" = synthetic
    if [[ $image == "$candidate" ]]; then
      docker exec "$cid" redis-cli INFO server | tr -d '\r' | grep '^redis_version:7\.4\.12$'
    fi
    stop
  done
fi
echo "$service storage and privilege checks passed"
