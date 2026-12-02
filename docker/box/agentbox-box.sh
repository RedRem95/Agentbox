#!/usr/bin/env bash
# agentbox-box – the project's helpers from inside the box, through the agentbox server.
# What may be done is decided by the server: logs and restarts only where the helper's plugin
# allows it, and never while someone else holds a lease on it.
set -euo pipefail

usage() {
  cat <<'USAGE'
usage: agentbox-box <command> [arguments]

  helpers                          the project's helpers: host name, state, lease
  logs <helper> [lines]            a helper's log (default: last 300 lines)
  restart <helper> [--force]       restart a helper (refused while someone else holds it)
  lease <helper> [minutes] [why]   reserve a helper for yourself (default 30 minutes)
  release <helper>                 give it back

Leases are held in your name: $AGENTBOX_HOLDER, or "<user>@<box>" if that is not set.
USAGE
}

case "${1:-}" in -h|--help|help|"") usage; exit 0 ;; esac

[[ -n "${AGENTBOX_SERVER_URL:-}" && -n "${AGENTBOX_TOKEN:-}" ]] || {
  echo "agentbox-box: this box has no connection to the agentbox server" >&2
  exit 1
}
HOLDER=${AGENTBOX_HOLDER:-$(id -un)@$(hostname)}

api() {  # <method> <path> [json]
  local out code
  out=$(mktemp)
  code=$(curl -sS -o "$out" -w '%{http_code}' -X "$1" \
    -H "authorization: Bearer $AGENTBOX_TOKEN" -H 'content-type: application/json' \
    ${3:+--data "$3"} "$AGENTBOX_SERVER_URL$2") || { rm -f "$out"; exit 1; }
  if [[ "$code" -ge 400 ]]; then
    jq -r '.error.message // .' "$out" >&2 2>/dev/null || cat "$out" >&2
    rm -f "$out"
    exit 1
  fi
  cat "$out"
  rm -f "$out"
}

uri() { jq -rn --arg v "$1" '$v|@uri'; }

case "${1:-}" in
  helpers)
    api GET /api/v1/box/helpers | jq -r '
      (["HELPER", "PLUGIN", "STATE", "LEASE"] | @tsv),
      (.[] | [.name, .plugin, .status, (if .lease then "\(.lease.holder) until \(.lease.expiresAt)" else "-" end)] | @tsv)' \
      | column -t -s $'\t' ;;
  logs)
    [[ -n "${2:-}" ]] || { usage; exit 2; }
    api GET "/api/v1/box/helpers/$(uri "$2")/logs?tail=${3:-300}" ;;
  restart)
    [[ -n "${2:-}" ]] || { usage; exit 2; }
    force=false; [[ "${3:-}" == "--force" ]] && force=true
    api POST "/api/v1/box/helpers/$(uri "$2")/restart" \
      "$(jq -cn --arg h "$HOLDER" --argjson f "$force" '{holder: $h, force: $f}')" >/dev/null
    echo "restarted $2" ;;
  lease)
    [[ -n "${2:-}" ]] || { usage; exit 2; }
    api POST /api/v1/box/leases \
      "$(jq -cn --arg n "$2" --arg h "$HOLDER" --argjson m "${3:-30}" --arg p "${4:-}" \
        '{helper: $n, holder: $h, minutes: $m, purpose: $p}')" \
      | jq -r '"\(.helper) is yours until \(.expiresAt)"' ;;
  release)
    [[ -n "${2:-}" ]] || { usage; exit 2; }
    api DELETE "/api/v1/box/leases/$(uri "$2")?holder=$(uri "$HOLDER")" >/dev/null
    echo "released $2" ;;
  *) usage; exit 2 ;;
esac
