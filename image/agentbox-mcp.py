#!/usr/bin/env python3
"""agentbox MCP server (stdio) – helper containers of this box and reservations between agents.

Tools: helpers, helper_lease, helper_release, helper_logs, helper_restart.
Also usable from the shell:  agentbox-mcp list | leases | lease <name> [minutes] [purpose] |
                             release <name> | check <name>   (check: exit 1 if reserved by someone else)

Reservations live in a volume shared by all boxes on the host (one JSON file per helper,
guarded by flock), so agents of different projects see each other's reservations.
Only the Python standard library is used.
"""
from __future__ import annotations

import fcntl
import json
import os
import socket
import sys
import time
import urllib.error
import urllib.request
from contextlib import contextmanager
from pathlib import Path

HELPERS_FILE = Path(os.environ.get("AGENTBOX_HELPERS_FILE", "/etc/agentbox/helpers.json"))
COORD = Path(os.environ.get("AGENTBOX_COORD", "/var/lib/agentbox/coord"))
VERSION = "1.0"


def me() -> str:
    """Who holds a reservation: <box>/<session>."""
    return f"{socket.gethostname()}/{os.environ.get('AGENTBOX_SESSION') or 'shell'}"


def helpers() -> list[dict]:
    try:
        return json.loads(HELPERS_FILE.read_text())
    except (OSError, ValueError):
        return []


def find(name: str) -> dict:
    for h in helpers():
        if name in (h.get("name"), h.get("instance")) or h.get("name", "").endswith("-" + name):
            return h
    known = ", ".join(h.get("instance") or h.get("name", "?") for h in helpers()) or "none"
    raise ValueError(f"unknown helper '{name}' (known: {known})")


# ---------------------------------------------------------------- reservations
@contextmanager
def locked():
    COORD.mkdir(parents=True, exist_ok=True)
    with open(COORD / ".lock", "a+") as f:
        fcntl.flock(f, fcntl.LOCK_EX)
        try:
            yield
        finally:
            fcntl.flock(f, fcntl.LOCK_UN)


def _lease_file(name: str) -> Path:
    return COORD / f"{name}.json"


def lease_of(name: str) -> dict | None:
    try:
        lease = json.loads(_lease_file(name).read_text())
    except (OSError, ValueError):
        return None
    return lease if lease.get("until", 0) > time.time() else None


def lease(name: str, minutes: float = 30, purpose: str = "") -> dict:
    h = find(name)
    minutes = max(1.0, min(float(minutes), 24 * 60))
    with locked():
        cur = lease_of(h["name"])
        if cur and cur["holder"] != me():
            return {"granted": False, "helper": h["name"], **cur, "minutes_left": _left(cur)}
        new = {"holder": me(), "purpose": purpose, "since": (cur or {}).get("since", time.time()),
               "until": time.time() + minutes * 60}
        tmp = _lease_file(h["name"]).with_suffix(".tmp")
        old = os.umask(0)
        try:
            tmp.write_text(json.dumps(new))
            tmp.chmod(0o666)
        finally:
            os.umask(old)
        tmp.replace(_lease_file(h["name"]))
        return {"granted": True, "helper": h["name"], **new, "minutes_left": _left(new)}


def release(name: str, force: bool = False) -> dict:
    h = find(name)
    with locked():
        cur = lease_of(h["name"])
        if not cur:
            return {"released": True, "helper": h["name"], "note": "was not reserved"}
        if cur["holder"] != me() and not force:
            return {"released": False, "helper": h["name"], "holder": cur["holder"], "purpose": cur.get("purpose")}
        _lease_file(h["name"]).unlink(missing_ok=True)
        return {"released": True, "helper": h["name"]}


def _left(lease_: dict) -> int:
    return max(0, round((lease_["until"] - time.time()) / 60))


def blocked_by_other(name: str) -> dict | None:
    cur = lease_of(name)
    return cur if cur and cur["holder"] != me() else None


# ---------------------------------------------------------------- docker (restricted proxy)
def _api(path: str, method: str = "GET") -> bytes:
    host = os.environ.get("DOCKER_HOST", "")
    if not host.startswith("tcp://"):
        raise PermissionError("no Docker access for this box (android.docker_control / helpers.<x>.docker_control)")
    req = urllib.request.Request(f"http://{host[len('tcp://'):]}{path}", method=method)
    with urllib.request.urlopen(req, timeout=30) as r:
        return r.read()


def _demux(data: bytes) -> str:
    """Docker log stream: 8-byte header per frame unless the container has a TTY."""
    if len(data) < 8 or data[0] not in (0, 1, 2) or data[1:4] != bytes(3):
        return data.decode(errors="replace")
    out, i = [], 0
    while i + 8 <= len(data):
        n = int.from_bytes(data[i + 4:i + 8], "big")
        out.append(data[i + 8:i + 8 + n])
        i += 8 + n
    return b"".join(out).decode(errors="replace")


def state(h: dict) -> dict:
    s: dict = {}
    if h.get("docker_control"):
        try:
            info = json.loads(_api(f"/containers/{h['name']}/json"))
            st = info.get("State", {})
            s.update(status=st.get("Status"), restarts=info.get("RestartCount"),
                     oom_killed=st.get("OOMKilled"), exit_code=st.get("ExitCode"))
        except (urllib.error.URLError, PermissionError, ValueError) as e:
            s["status"] = f"unknown ({e})"
    return s


# ---------------------------------------------------------------- tools
def t_helpers(_: dict) -> dict:
    out = []
    for h in helpers():
        cur = lease_of(h["name"])
        out.append({
            "name": h["name"], "short": h.get("instance"), "plugin": h.get("plugin"),
            "shared": h.get("shared", False), "description": h.get("description"),
            "how_to_use": h.get("agent_info"), "adb": h.get("adb"), "connect": h.get("connect"),
            "mcp": h.get("mcp"), "you_may_restart_and_read_logs": bool(h.get("docker_control")),
            "reserved": ({"by": cur["holder"], "mine": cur["holder"] == me(), "purpose": cur.get("purpose"),
                          "minutes_left": _left(cur)} if cur else None),
            **state(h),
        })
    return {"you": me(), "helpers": out}


def t_lease(a: dict) -> dict:
    return lease(a["name"], a.get("minutes", 30), a.get("purpose", ""))


def t_release(a: dict) -> dict:
    return release(a["name"], bool(a.get("force", False)))


def t_logs(a: dict) -> dict:
    h = find(a["name"])
    if not h.get("docker_control"):
        raise PermissionError(f"no Docker access to {h['name']}")
    lines = int(a.get("lines", 200))
    data = _api(f"/containers/{h['name']}/logs?stdout=1&stderr=1&timestamps=1&tail={lines}")
    return {"helper": h["name"], "log": _demux(data)[-60000:]}


def t_restart(a: dict) -> dict:
    h = find(a["name"])
    if not h.get("docker_control"):
        raise PermissionError(f"no Docker access to {h['name']}")
    other = blocked_by_other(h["name"])
    if other and not a.get("force"):
        return {"restarted": False, "helper": h["name"], "reserved_by": other["holder"],
                "purpose": other.get("purpose"), "minutes_left": _left(other),
                "hint": "wait for the reservation to end or ask the user; force only if they agree"}
    _api(f"/containers/{h['name']}/restart?t=10", method="POST")
    return {"restarted": True, "helper": h["name"],
            "hint": "adb reconnects within ~10 s once the emulator has booted" if h.get("adb") else None}


NAME = {"type": "string", "description": "helper name or short name (e.g. phone)"}
TOOLS = {
    "helpers": (t_helpers, "List the helper containers of this box (emulators, databases, …): what they are, "
                "how to reach them, whether you may restart them, their state and who has reserved them.",
                {"type": "object", "properties": {}}),
    "helper_lease": (t_lease, "Reserve a helper for a while, e.g. before installing an app on or testing with a "
                     "shared emulator. Renew by calling again. Fails if someone else holds it.",
                     {"type": "object", "required": ["name"], "properties": {
                         "name": NAME, "minutes": {"type": "number", "default": 30, "description": "1–1440"},
                         "purpose": {"type": "string", "description": "short note for the others"}}}),
    "helper_release": (t_release, "Give a reservation back as soon as you are done.",
                       {"type": "object", "required": ["name"], "properties": {
                           "name": NAME, "force": {"type": "boolean", "default": False,
                                                   "description": "also someone else's – only if the user says so"}}}),
    "helper_logs": (t_logs, "Container log of a helper (only helpers you may control).",
                    {"type": "object", "required": ["name"], "properties": {
                        "name": NAME, "lines": {"type": "integer", "default": 200}}}),
    "helper_restart": (t_restart, "Restart a helper container (only helpers you may control). Refuses while "
                       "someone else has it reserved unless force is set.",
                       {"type": "object", "required": ["name"], "properties": {
                           "name": NAME, "force": {"type": "boolean", "default": False}}}),
}


def handle(msg: dict) -> dict | None:
    mid, method = msg.get("id"), msg.get("method")
    if mid is None:              # notification (initialized, cancelled, …)
        return None
    try:
        if method == "initialize":
            ver = (msg.get("params") or {}).get("protocolVersion") or "2025-06-18"
            result = {"protocolVersion": ver, "capabilities": {"tools": {}},
                      "serverInfo": {"name": "agentbox", "version": VERSION},
                      "instructions": "Helper containers of this agentbox and reservations between agents."}
        elif method == "ping":
            result = {}
        elif method == "tools/list":
            result = {"tools": [{"name": n, "description": d, "inputSchema": s} for n, (_, d, s) in TOOLS.items()]}
        elif method == "tools/call":
            p = msg.get("params") or {}
            fn = TOOLS.get(p.get("name"), (None,))[0]
            if not fn:
                return _err(mid, -32602, f"unknown tool {p.get('name')}")
            try:
                out = fn(p.get("arguments") or {})
                result = {"content": [{"type": "text", "text": json.dumps(out, indent=2, ensure_ascii=False)}]}
            except Exception as e:  # noqa: BLE001 – tool errors go back to the agent, not crash the server
                result = {"content": [{"type": "text", "text": f"{type(e).__name__}: {e}"}], "isError": True}
        else:
            return _err(mid, -32601, f"method not found: {method}")
        return {"jsonrpc": "2.0", "id": mid, "result": result}
    except Exception as e:  # noqa: BLE001
        return _err(mid, -32603, str(e))


def _err(mid, code: int, text: str) -> dict:
    return {"jsonrpc": "2.0", "id": mid, "error": {"code": code, "message": text}}


def serve() -> None:
    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        try:
            msg = json.loads(line)
        except ValueError:
            print(json.dumps(_err(None, -32700, "parse error")), flush=True)
            continue
        for m in (msg if isinstance(msg, list) else [msg]):
            resp = handle(m)
            if resp is not None:
                print(json.dumps(resp, ensure_ascii=False), flush=True)


def cli(argv: list[str]) -> int:
    cmd = argv[0]
    if cmd == "list":
        print(json.dumps(t_helpers({}), indent=2, ensure_ascii=False))
    elif cmd == "leases":
        for h in helpers():
            cur = lease_of(h["name"])
            print(f"{h['name']:<26} " + (f"{cur['holder']} ({_left(cur)} min) {cur.get('purpose', '')}" if cur else "free"))
    elif cmd == "lease":
        r = lease(argv[1], float(argv[2]) if len(argv) > 2 else 30, " ".join(argv[3:]))
        print(json.dumps(r, ensure_ascii=False))
        return 0 if r["granted"] else 1
    elif cmd == "release":
        r = release(argv[1], "--force" in argv)
        print(json.dumps(r, ensure_ascii=False))
        return 0 if r["released"] else 1
    elif cmd == "check":
        other = blocked_by_other(find(argv[1])["name"])
        if other:
            print(f"reserved by {other['holder']} for {_left(other)} more min: {other.get('purpose', '')}")
            return 1
    else:
        print(__doc__)
        return 2
    return 0


if __name__ == "__main__":
    sys.exit(cli(sys.argv[1:]) if len(sys.argv) > 1 else serve())
