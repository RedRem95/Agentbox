#!/usr/bin/env bash
# agentbox-agent <agent> <session-name> [--no-resume]
# Starts a coding agent with a named session and resumes exactly that session next time.
#
#   claude  named at start (-n). Resumes by name once a session with that name exists in this
#           directory; before that it continues the latest session here and gives it the name
#           (so existing sessions are adopted), or starts a new named one.
#   codex   has no way to name a session at start. Resumes by name if the session was named
#           (/rename inside codex), otherwise the latest session here, otherwise a new one.
#   others  started as before (resume where the agent supports it).
set -uo pipefail

agent=${1:?agent missing}
name=${2:?session name missing}
export AGENTBOX_SESSION=$name   # agentbox-mcp: wer eine Reservierung hält (<box>/<session>)
resume=1
[[ "${3:-}" == --no-resume ]] && resume=0

# Claude keeps sessions per directory in ~/.claude/projects/<path with non-alphanumerics as ->/
claude_has_name() {
  local dir
  dir="$HOME/.claude/projects/$(pwd | sed 's/[^a-zA-Z0-9]/-/g')"
  grep -qsF -e "\"customTitle\":\"$1\"" -e "\"customTitle\": \"$1\"" "$dir"/*.jsonl
}

codex_has_name() {
  grep -qsF "\"$1\"" "${CODEX_HOME:-$HOME/.codex}/session_index.jsonl"
}

case "$agent" in
  claude)
    if ((resume)) && claude_has_name "$name"; then
      exec claude --resume "$name"
    fi
    if ((resume)); then
      claude --continue -n "$name" && exit 0
    fi
    exec claude -n "$name" ;;
  codex)
    if ((resume)) && codex_has_name "$name"; then
      exec codex resume "$name"
    fi
    if ((resume)); then
      codex resume --last && exit 0
    fi
    exec codex ;;
  opencode)
    if ((resume)); then opencode --continue && exit 0; fi
    exec opencode ;;
  gemini)
    if ((resume)); then gemini --resume latest && exit 0; fi
    exec gemini ;;
  *)
    exec "$agent" ;;
esac
