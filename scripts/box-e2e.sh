#!/usr/bin/env bash
# End to end with real containers: a server with the built-in runner starts a box from the given
# image with a public repository and a Postgres helper, then checks the box from the inside, and
# runs an agent session through agentboxd (with the fake agent, so no login is needed), and takes
# a screenshot of an app in the box (the fake agents install no browser, so through the preview
# container next to the box).
#   scripts/box-e2e.sh agentbox-box:dev
# Needs Docker, Bun, curl and jq. Everything it creates is named "abe2e-*" and removed at the end.
set -euo pipefail

IMAGE=${1:?usage: box-e2e.sh <box image>}
PORT=${E2E_PORT:-18425}
B=http://127.0.0.1:$PORT
DATA=$(mktemp -d)
ROOT=$(cd "$(dirname "$0")/.." && pwd)
SERVER_PID=""
RUNNER_PID=""

cleanup() {
  [[ -n "$SERVER_PID" ]] && kill "$SERVER_PID" 2>/dev/null || true
  [[ -n "$RUNNER_PID" ]] && kill "$RUNNER_PID" 2>/dev/null || true
  docker ps -aq --filter name=abe2e | xargs -r docker rm -f >/dev/null
  docker volume ls -q --filter name=abe2e- | xargs -r docker volume rm >/dev/null
  docker volume rm abe2e-dind-data >/dev/null 2>&1 || true
  docker network ls -q --filter name=abe2e- | xargs -r docker network rm >/dev/null
  # the inner Docker's socket belongs to root
  [[ -d "$DATA/dind" ]] && docker run --rm -v "$DATA:/d" --entrypoint rm docker:28-dind -rf /d/dind
  rm -rf "$DATA"
}
trap cleanup EXIT

AGENTBOX_PORT=$PORT AGENTBOX_CODE_PORT=$((PORT + 2)) AGENTBOX_ADMIN_PASSWORD=e2e-password-123 \
  AGENTBOX_BOX_IMAGE=$IMAGE \
  AGENTBOX_NAME_PREFIX=abe2e AGENTBOX_SSH_PORTS=2390-2399 AGENTBOX_APP_PORTS=8390-8399 \
  AGENTBOX_RUSTDESK_PORTS=21391-21399 \
  AGENTBOX_BOX_ENV=AGENTBOX_FAKE_AGENTS=1 \
  bun "$ROOT/packages/server/src/main.ts" server --data "$DATA" --no-ui > "$DATA/server.log" 2>&1 &
SERVER_PID=$!
for _ in $(seq 1 30); do curl -fsS "$B/api/v1/health" >/dev/null 2>&1 && break; sleep 1; done

TOKEN=$(curl -fsS -X POST "$B/api/v1/auth/login" -H 'content-type: application/json' \
  -d '{"username":"admin","password":"e2e-password-123","client":"cli"}' | jq -r .token)
api() { curl -fsS -X "$1" "$B$2" -H "authorization: Bearer $TOKEN" -H 'content-type: application/json' ${3:+-d "$3"}; }

# commits in the boxes: a committer and a co-author, added by the commit-msg hook
api PUT /api/v1/settings/git '{"committer":{"mode":"custom","name":"E2E Agent","email":"agent@example.com"},
  "coAuthors":[{"name":"Rita Schmidt","email":"1234+rita@users.noreply.github.com","login":"rita"}]}' >/dev/null

api POST /api/v1/projects '{"name":"E2E","box":{"cpus":2,"memoryGb":2},
  "repos":[{"url":"https://github.com/sindresorhus/is-plain-obj.git","setup":"npm install --silent"}],
  "helpers":[{"name":"db","plugin":"postgres","memoryGb":0.5,"shared":true}]}' >/dev/null
api POST /api/v1/projects/e2e/box/start >/dev/null

state=""
for _ in $(seq 1 90); do
  status=$(api GET /api/v1/projects/e2e/box)
  state=$(jq -r .state <<<"$status")
  [[ "$state" == running || "$state" == error ]] && break
  jq -r '"  " + (.detail // "")' <<<"$status"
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
  # the shared postgres: a role and a database of its own, no superuser
  for _ in $(seq 1 30); do psql -tAc "select current_user" 2>/dev/null | grep -qx e2e && break; sleep 1; done
  psql -tAc "select current_user, current_database()" | grep -qx "e2e|e2e"
  psql -tAc "select rolsuper from pg_roles where rolname = current_user" | grep -qx f
  ! psql -d agentbox -tAc "select 1" 2>/dev/null
  psql -tAc "select 40 + 2" | grep -qx 42
  agentbox-box helpers | grep -q "^db "
  agentbox-box lease db 5 e2e | grep -q "is yours"
  agentbox-box release db | grep -q released
'
# setup steps: planned from the spec, printed by the health check, read by the server
docker exec abe2e-e2e jq -e '[.steps[] | select(.state == "done") | .label]
  | (index("Clone is-plain-obj") != null) and (index("Set up is-plain-obj") != null)' \
  /run/agentbox/progress.json >/dev/null
docker inspect abe2e-e2e --format '{{json .State.Health.Log}}' | jq -e 'last.Output | contains("Clone is-plain-obj")' >/dev/null
echo "box checks passed"

# ---- agents: the box's daemon links up, a session runs over ACP, a permission becomes a question
wait_for() {  # <jq filter on the response> <path> [seconds]
  local out=""
  for _ in $(seq 1 "${3:-60}"); do
    out=$(api GET "$2")
    [[ "$(jq -r "$1" <<<"$out")" == true ]] && { echo "$out"; return 0; }
    sleep 1
  done
  echo "timed out waiting for $1 on $2: $out" >&2
  tail -30 "$DATA/server.log" >&2
  docker exec abe2e-e2e tail -30 /run/agentbox/agentboxd.log >&2 || true
  return 1
}
SID=$(wait_for 'any(.[]; .name == "e2e")' "/api/v1/sessions?project=e2e" | jq -r '.[] | select(.name == "e2e") | .id')
api POST "/api/v1/sessions/$SID/prompt" '{"text":"Install libvips"}' >/dev/null
QID=$(wait_for 'any(.[]; .kind == "permission")' "/api/v1/questions?state=open" | jq -r '.[0].id')
api POST "/api/v1/questions/$QID/answer" '{"option":"allow"}' >/dev/null
wait_for '.state == "idle" and (.lastText | test("Done"))' "/api/v1/sessions/$SID" >/dev/null
echo "agent session passed"

docker exec -u dev abe2e-e2e bash -lc '
  set -e
  grep -q "agentbox:begin" ~/.claude/CLAUDE.md
  grep -q "E2E" ~/.claude/CLAUDE.md
  jq -e ".mcpServers.agentbox.command == \"agentboxd\"" ~/.claude.json >/dev/null
  printf "%s\n" "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"initialize\",\"params\":{\"protocolVersion\":\"2025-06-18\",\"capabilities\":{},\"clientInfo\":{\"name\":\"e2e\",\"version\":\"1\"}}}" \
    "{\"jsonrpc\":\"2.0\",\"method\":\"notifications/initialized\"}" \
    "{\"jsonrpc\":\"2.0\",\"id\":2,\"method\":\"tools/list\"}" \
    | timeout 10 agentboxd mcp | grep -q ask_user
'
# The terminal: the session moves into a herdr tab and back.
api POST "/api/v1/sessions/$SID/mode" '{"mode":"terminal"}' >/dev/null
for _ in $(seq 1 20); do
  docker exec -u dev abe2e-e2e herdr tab list | grep -q '"label":"e2e"' && break
  sleep 1
done
docker exec -u dev abe2e-e2e herdr tab list | grep -q '"label":"e2e"'
api POST "/api/v1/sessions/$SID/mode" '{"mode":"chat"}' >/dev/null
for _ in $(seq 1 20); do
  docker exec -u dev abe2e-e2e herdr tab list | grep -q '"label":"e2e"' || break
  sleep 1
done
if docker exec -u dev abe2e-e2e herdr tab list | grep -q '"label":"e2e"'; then
  echo "the session's terminal tab is still open"
  docker exec abe2e-e2e tail -20 /run/agentbox/agentboxd.log
  docker exec abe2e-e2e ls -la /run/agentbox /run/agentbox/sessions
  exit 1
fi
echo "agent checks passed"

# ---- git: committer, co-author trailer from the hook, the credential helper without GitHub
for _ in $(seq 1 30); do
  docker exec -u dev abe2e-e2e test -f /home/dev/.config/agentbox/git.json && break
  sleep 1
done
docker exec -u dev abe2e-e2e bash -lc '
  set -ex
  cd /tmp && rm -rf e2e-commit && git init -q e2e-commit && cd e2e-commit
  git commit -q --allow-empty -m "An empty commit"
  git log -1 --format=%an | grep -qx "E2E Agent"
  git log -1 --format=%B | grep -qx "Co-authored-by: Rita Schmidt <1234+rita@users.noreply.github.com>"
  test -z "$(printf "protocol=https
host=github.com
path=x/y.git

" | agentboxd git-credential get)"
'
echo "git checks passed"

# ---- agent plugins: the box gets the list and reports back (the fake agents install no claude)
api PUT /api/v1/settings/agent-plugins '{"sources":[{"id":"acme","kind":"marketplace","url":"acme/claude-plugins",
  "marketplace":"acme","ref":null,"description":""}],
  "plugins":[{"agent":"claude","source":"acme","plugin":"formatter","version":null}]}' >/dev/null
wait_for '.effective[0].status.state == "waiting"' /api/v1/projects/e2e/agent-plugins >/dev/null
echo "plugin checks passed"

# ---- app ports: an app started from a terminal is published, listed and shown in a screenshot
docker exec -d -u dev -e AGENTBOX_TERMINAL=web -w /src abe2e-e2e node -e \
  "require('http').createServer((q, s) => s.end('<h1>e2e app</h1>')).listen(8390, '0.0.0.0')"
wait_for 'any(.listening[]; .port == 8390 and .http and .origin == "terminal")' \
  /api/v1/projects/e2e/ports >/dev/null
jq -e '.published == [8390, 8391, 8392]' <<<"$(api GET /api/v1/projects/e2e/ports)" >/dev/null
curl -fsS http://127.0.0.1:8390/ | grep -q "e2e app"
curl -fsS -D "$DATA/shot.headers" -o "$DATA/shot.png" \
  -H "authorization: Bearer $TOKEN" "$B/api/v1/projects/e2e/ports/8390/screenshot"
head -c 8 "$DATA/shot.png" | od -An -tx1 | grep -q "89 50 4e 47 0d 0a 1a 0a"
grep -qi "^x-agentbox-via: container" "$DATA/shot.headers"
[[ -z "$(docker ps -aq --filter name=abe2e-preview)" ]] || { echo "preview container left"; exit 1; }
echo "port checks passed"

# ---- a task: real worktrees on task/<id>, the pre-push hook, task_complete checked with git
TID=$(api POST /api/v1/projects/e2e/tasks '{"prompt":"Check that the readme is right and finish."}' | jq -r .id)
wait_for '.state == "done"' "/api/v1/tasks/$TID" >/dev/null
docker exec -u dev abe2e-e2e bash -lc "
  set -ex
  cd /src/.tasks/$TID/is-plain-obj
  test \"\$(git branch --show-current)\" = task/$TID
  test \"\$(git config core.hooksPath)\" = /src/.tasks/$TID/.hooks
  # the hook refuses before anything is sent (a local remote, so no login is needed)
  git init --quiet --bare /tmp/e2e-remote.git
  if git push /tmp/e2e-remote.git HEAD:main >/tmp/push.log 2>&1; then echo pushed to main; exit 1; fi
  grep -q 'pushes only to task/$TID' /tmp/push.log || { cat /tmp/push.log; exit 1; }
  git push --quiet /tmp/e2e-remote.git HEAD:task/$TID
" || { echo "task checks failed"; api GET "/api/v1/tasks/$TID"; exit 1; }
jq -e '.result.noChanges and (.result.checks | length == 1)' <<<"$(api GET "/api/v1/tasks/$TID")" >/dev/null
api DELETE "/api/v1/tasks/$TID/worktrees" >/dev/null
docker exec abe2e-e2e test ! -e "/src/.tasks/$TID"
echo "task checks passed"

# ---- RustDesk address book against a real API server (lejianwen/rustdesk-api), LAN only
docker run -d --name abe2e-rdapi -p 127.0.0.1:21390:21114 lejianwen/rustdesk-api:v2.7 >/dev/null
for _ in $(seq 1 30); do curl -fsS http://127.0.0.1:21390/api/version >/dev/null 2>&1 && break; sleep 1; done
RD_PW=$(docker logs abe2e-rdapi 2>&1 | sed -n 's/.*Admin Password Is: \([^ ]*\).*/\1/p' | head -1)
api PUT /api/v1/settings/rustdesk '{"mode":"lan","idServer":"","relayServer":"","key":"",
  "apiServer":"http://127.0.0.1:21390","direct":false,"password":"box"}' >/dev/null
api POST /api/v1/projects '{"name":"Remote Desk","repos":[],
  "desktop":{"enabled":true,"rustdesk":true,"resolution":"1600x900"}}' >/dev/null
api PUT /api/v1/settings/rustdesk/address-book "{\"enabled\":true,\"target\":\"personal\",\"sharedName\":\"\",
  \"accounts\":[{\"username\":\"admin\",\"password\":\"$RD_PW\"}],\"alias\":\"{name}\",\"tags\":[\"agentbox\"],
  \"password\":true,\"lanHost\":\"box.example\"}" >/dev/null
jq -e '.status[0].ok and .status[0].entries == 1' \
  <<<"$(api POST /api/v1/settings/rustdesk/address-book/sync)" >/dev/null
RD_TOKEN=$(curl -fsS -X POST http://127.0.0.1:21390/api/login -H 'content-type: application/json' \
  -d "{\"username\":\"admin\",\"password\":\"$RD_PW\",\"id\":\"e2e\",\"uuid\":\"e2e\"}" | jq -r .access_token)
RD_GUID=$(curl -fsS -X POST http://127.0.0.1:21390/api/ab/personal -H "authorization: Bearer $RD_TOKEN" | jq -r .guid)
curl -fsS -X POST "http://127.0.0.1:21390/api/ab/peers?ab=$RD_GUID" -H "authorization: Bearer $RD_TOKEN" \
  | jq -e '.data | any(.id == "box.example:21391" and .alias == "Remote Desk" and (.tags | index("agentbox")))' >/dev/null
# The recommended setup: an account of its own for agentbox owns a shared address book, shared
# read-only with the person who should see the boxes; agentbox never gets that person's password.
RD_ADMIN=$(curl -fsS -X POST http://127.0.0.1:21390/api/admin/login -H 'content-type: application/json' \
  -d "{\"username\":\"admin\",\"password\":\"$RD_PW\"}" | jq -r .data.token)
rd_admin() { curl -fsS -X POST "http://127.0.0.1:21390$1" -H "api-token: $RD_ADMIN" -H 'content-type: application/json' -d "$2" >/dev/null; }
rd_admin /api/admin/user/create '{"username":"agentbox","group_id":1,"is_admin":false,"status":1}'
rd_admin /api/admin/user/create '{"username":"person","group_id":1,"is_admin":false,"status":1}'
rd_user() { curl -fsS "http://127.0.0.1:21390/api/admin/user/list?page=1&page_size=50" -H "api-token: $RD_ADMIN" \
  | jq -r --arg u "$1" '.data.list[] | select(.username == $u) | .id'; }
RD_BOT=$(rd_user agentbox); RD_PERSON=$(rd_user person)
rd_admin /api/admin/user/changePwd "{\"id\":$RD_BOT,\"password\":\"agentbox-pw-1\"}"
rd_admin /api/admin/user/changePwd "{\"id\":$RD_PERSON,\"password\":\"person-pw-1\"}"
rd_admin /api/admin/address_book_collection/create "{\"user_id\":$RD_BOT,\"name\":\"agentbox\"}"
RD_CID=$(curl -fsS "http://127.0.0.1:21390/api/admin/address_book_collection/list?page=1&page_size=50" \
  -H "api-token: $RD_ADMIN" | jq -r '.data.list[] | select(.name == "agentbox") | .id')
rd_admin /api/admin/address_book_collection_rule/create \
  "{\"user_id\":$RD_BOT,\"collection_id\":$RD_CID,\"type\":1,\"to_id\":$RD_PERSON,\"rule\":1}"
api PUT /api/v1/settings/rustdesk/address-book '{"enabled":true,"target":"shared","sharedName":"agentbox",
  "accounts":[{"username":"agentbox","password":"agentbox-pw-1"}],"alias":"{name}","tags":["agentbox"],
  "password":true,"lanHost":"box.example"}' >/dev/null
jq -e '.status[0].ok and .status[0].entries == 1' \
  <<<"$(api POST /api/v1/settings/rustdesk/address-book/sync)" >/dev/null
RD_PT=$(curl -fsS -X POST http://127.0.0.1:21390/api/login -H 'content-type: application/json' \
  -d '{"username":"person","password":"person-pw-1","id":"e2e-person","uuid":"e2e-person"}' | jq -r .access_token)
RD_SHARED=$(curl -fsS -X POST http://127.0.0.1:21390/api/ab/shared/profiles -H "authorization: Bearer $RD_PT" \
  | jq -r '.data[] | select(.name == "agentbox" and .owner == "agentbox" and .rule == 1) | .guid')
curl -fsS -X POST "http://127.0.0.1:21390/api/ab/peers?ab=$RD_SHARED" -H "authorization: Bearer $RD_PT" \
  | jq -e '.data | any(.alias == "Remote Desk" and .password != "")' >/dev/null

api DELETE /api/v1/projects/remote-desk >/dev/null
api POST /api/v1/settings/rustdesk/address-book/sync >/dev/null
curl -fsS -X POST "http://127.0.0.1:21390/api/ab/peers?ab=$RD_SHARED" -H "authorization: Bearer $RD_PT" \
  | jq -e '.data | length == 0' >/dev/null
curl -fsS -X POST "http://127.0.0.1:21390/api/ab/peers?ab=$RD_GUID" -H "authorization: Bearer $RD_TOKEN" \
  | jq -e '.data | length == 0' >/dev/null
echo "rustdesk address book checks passed"

# ---- a runner on another machine (Docker in Docker): it joins, a project moves there with its
# data (snapshot on the built-in runner, restored through the runner), its box links up through
# the runner's proxy, and a stop there takes a snapshot there.
DIND_SOCK="$DATA/dind/docker.sock"
mkdir -p "$DATA/dind"
docker run -d --privileged --name abe2e-dind -v "$DATA/dind:/var/run/dind" \
  -v abe2e-dind-data:/var/lib/docker docker:28-dind \
  dockerd --host=unix:///var/run/dind/docker.sock --group="$(id -g)" >/dev/null
dind() { docker -H "unix://$DIND_SOCK" "$@"; }
for _ in $(seq 1 60); do dind info >/dev/null 2>&1 && break; sleep 1; done
docker save "$IMAGE" | dind load >/dev/null
GW=$(docker network inspect bridge -f '{{(index .IPAM.Config 0).Gateway}}')
JOIN=$(api POST /api/v1/runners/join-tokens '{"name":"E2E Remote"}' | jq -r .token)
AGENTBOX_SERVER_URL=$B AGENTBOX_JOIN_TOKEN=$JOIN AGENTBOX_RUNNER_NAME="E2E Remote" \
  AGENTBOX_HOST_NAME=remote.example AGENTBOX_DOCKER_SOCKET="$DIND_SOCK" AGENTBOX_PORT=$((PORT + 1)) \
  AGENTBOX_BOX_SERVER_URL="http://$GW:$((PORT + 1))" AGENTBOX_SSH_PORTS=2380-2389 \
  AGENTBOX_APP_PORTS=8380-8389 AGENTBOX_RUSTDESK_PORTS=21380-21389 \
  bun "$ROOT/packages/server/src/main.ts" runner --data "$DATA/runner" > "$DATA/runner.log" 2>&1 &
RUNNER_PID=$!
wait_for 'any(.[]; .name == "E2E Remote" and .online)' /api/v1/runners >/dev/null \
  || { cat "$DATA/runner.log"; exit 1; }
RID=$(api GET /api/v1/runners | jq -r '.[] | select(.name == "E2E Remote") | .id')

api POST /api/v1/projects '{"name":"Mover","box":{"cpus":1,"memoryGb":1},"repos":[]}' >/dev/null
api PUT /api/v1/projects/mover/placement '{"runner":"local"}' >/dev/null
api POST /api/v1/projects/mover/box/start >/dev/null
wait_for '.state == "running"' /api/v1/projects/mover/box 180 >/dev/null
docker exec -u dev abe2e-mover bash -c \
  'echo "made on local" > /home/dev/marker && mkdir -p /src/work && echo wip > /src/work/notes'
api POST /api/v1/projects/mover/move "{\"to\":\"$RID\"}" >/dev/null
wait_for ".location == \"$RID\" and .move == null" /api/v1/projects/mover/placement 300 >/dev/null \
  || { api GET /api/v1/projects/mover/placement; cat "$DATA/runner.log"; exit 1; }
wait_for '.state == "running" and .host == "remote.example"' /api/v1/projects/mover/box 180 >/dev/null
dind exec -u dev abe2e-mover cat /home/dev/marker | grep -qx "made on local"
dind exec -u dev abe2e-mover cat /src/work/notes | grep -qx wip
[[ -z "$(docker ps -aq --filter name=abe2e-mover)" ]] || { echo "the box is still on the old runner"; exit 1; }
[[ -z "$(docker volume ls -q --filter name=abe2e-mover-)" ]] || { echo "volumes left on the old runner"; exit 1; }
# the box's agentboxd links up through the runner's proxy; logs come through the runner
wait_for 'any(.[]; .name == "mover")' "/api/v1/sessions?project=mover" 120 >/dev/null
api GET "/api/v1/containers/abe2e-mover/logs?tail=200" | grep -q "agentbox"
jq -e '.[0].reason == "move"' <<<"$(api GET /api/v1/projects/mover/snapshots)" >/dev/null
# a stop on the runner takes a snapshot there
api POST /api/v1/projects/mover/box/stop >/dev/null
wait_for '.state == "stopped"' /api/v1/projects/mover/box 180 >/dev/null
jq -e '.[0].reason == "stop" and .[0].runner == "E2E Remote" and (.[0].parts | index("home"))' \
  <<<"$(api GET /api/v1/projects/mover/snapshots)" >/dev/null
[[ -z "$(dind ps -aq --filter name=abe2e-job)" ]] || { echo "snapshot job left"; exit 1; }
api DELETE /api/v1/projects/mover >/dev/null
[[ -z "$(dind volume ls -q --filter name=abe2e-mover-)" ]] || { echo "volumes left on the runner"; exit 1; }
echo "runner checks passed"

api POST /api/v1/projects/e2e/box/stop >/dev/null
api DELETE /api/v1/projects/e2e >/dev/null
[[ -z "$(docker ps -aq --filter name=abe2e-e2e)" ]] || { echo "containers left after delete"; exit 1; }
echo "e2e passed"
