#!/usr/bin/env bash
# End to end with real containers: a server with the built-in runner starts a box from the given
# image with a public repository and a Postgres helper, then checks the box from the inside.
#   scripts/box-e2e.sh agentbox-box:dev
# Needs Docker, Bun, curl and jq. Everything it creates is named "abe2e-*" and removed at the end.
set -euo pipefail

IMAGE=${1:?usage: box-e2e.sh <box image>}
PORT=${E2E_PORT:-18425}
B=http://127.0.0.1:$PORT
DATA=$(mktemp -d)
ROOT=$(cd "$(dirname "$0")/.." && pwd)
SERVER_PID=""

cleanup() {
  [[ -n "$SERVER_PID" ]] && kill "$SERVER_PID" 2>/dev/null || true
  docker ps -aq --filter name=abe2e- | xargs -r docker rm -f >/dev/null
  docker volume ls -q --filter name=abe2e- | xargs -r docker volume rm >/dev/null
  docker network ls -q --filter name=abe2e- | xargs -r docker network rm >/dev/null
  rm -rf "$DATA"
}
trap cleanup EXIT

AGENTBOX_PORT=$PORT AGENTBOX_ADMIN_PASSWORD=e2e-password-123 AGENTBOX_BOX_IMAGE=$IMAGE \
  AGENTBOX_NAME_PREFIX=abe2e AGENTBOX_SSH_PORTS=2390-2399 \
  bun "$ROOT/packages/server/src/main.ts" server --data "$DATA" --no-ui > "$DATA/server.log" 2>&1 &
SERVER_PID=$!
for _ in $(seq 1 30); do curl -fsS "$B/api/v1/health" >/dev/null 2>&1 && break; sleep 1; done

TOKEN=$(curl -fsS -X POST "$B/api/v1/auth/login" -H 'content-type: application/json' \
  -d '{"username":"admin","password":"e2e-password-123","client":"cli"}' | jq -r .token)
api() { curl -fsS -X "$1" "$B$2" -H "authorization: Bearer $TOKEN" -H 'content-type: application/json' ${3:+-d "$3"}; }

api POST /api/v1/projects '{"name":"E2E","box":{"cpus":2,"memoryGb":2},
  "repos":[{"url":"https://github.com/sindresorhus/is-plain-obj.git","setup":"npm install --silent"}],
  "helpers":[{"name":"db","plugin":"postgres","memoryGb":0.5}]}' >/dev/null
api POST /api/v1/projects/e2e/box/start >/dev/null

state=""
for _ in $(seq 1 90); do
  status=$(api GET /api/v1/projects/e2e/box)
  state=$(jq -r .state <<<"$status")
  [[ "$state" == running || "$state" == error ]] && break
  sleep 5
done
echo "box: $state"
if [[ "$state" != running ]]; then
  jq . <<<"$status"; cat "$DATA/server.log"; docker logs abe2e-e2e 2>&1 | tail -50
  exit 1
fi

docker exec -u dev abe2e-e2e bash -lc '
  set -e
  test -f /src/is-plain-obj/package.json
  test -f /src/is-plain-obj/.git/agentbox-setup-done
  psql -tAc "select 40 + 2" | grep -qx 42
  agentbox-box helpers | grep -q "^db "
  agentbox-box lease db 5 e2e | grep -q "is yours"
  agentbox-box release db | grep -q released
'
echo "box checks passed"

api POST /api/v1/projects/e2e/box/stop >/dev/null
api DELETE /api/v1/projects/e2e >/dev/null
[[ -z "$(docker ps -aq --filter name=abe2e-e2e)" ]] || { echo "containers left after delete"; exit 1; }
echo "e2e passed"
