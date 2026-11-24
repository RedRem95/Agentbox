"""agentbox-mcp (image/agentbox-mcp.py): MCP over stdio, reservations between two agents, restart guard."""
import http.server
import json
import os
import subprocess
import threading
import time
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[2]
MCP = ROOT / "image" / "agentbox-mcp.py"
EMU = ROOT / "image" / "emu.sh"

HELPERS = [
    {"name": "agentbox-phone", "instance": "phone", "plugin": "android-emulator", "kind": "android-emulator",
     "shared": True, "adb": "agentbox-phone:5555", "docker_control": True, "agent_info": "Android emulator"},
    {"name": "tr-db", "instance": "db", "plugin": "postgres", "kind": "service", "shared": False,
     "connect": "tr-db:5432", "docker_control": False},
]


class FakeDocker(http.server.BaseHTTPRequestHandler):
    calls: list[str] = []

    def _send(self, body: bytes, ctype="application/json"):
        self.send_response(200)
        self.send_header("Content-Type", ctype)
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):  # noqa: N802
        FakeDocker.calls.append("GET " + self.path)
        if self.path.endswith("/json"):
            self._send(json.dumps({"RestartCount": 3, "State": {"Status": "running", "OOMKilled": True,
                                                                  "ExitCode": 0}}).encode())
        else:
            data = b"boot completed\n"
            self._send(bytes([1, 0, 0, 0]) + len(data).to_bytes(4, "big") + data)

    def do_POST(self):  # noqa: N802
        FakeDocker.calls.append("POST " + self.path)
        self.send_response(204)
        self.end_headers()

    def log_message(self, *a):
        pass


@pytest.fixture
def env(tmp_path):
    srv = http.server.HTTPServer(("127.0.0.1", 0), FakeDocker)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    FakeDocker.calls = []
    (tmp_path / "helpers.json").write_text(json.dumps(HELPERS))
    bin_dir = tmp_path / "bin"
    bin_dir.mkdir()
    (bin_dir / "agentbox-mcp").write_text(f"#!/bin/sh\nexec python3 {MCP} \"$@\"\n")
    (bin_dir / "agentbox-mcp").chmod(0o755)
    (bin_dir / "docker").write_text('#!/bin/sh\necho "docker $*" >> "$DOCKER_CALLS"\n')
    (bin_dir / "docker").chmod(0o755)
    emus = tmp_path / "emulators"
    emus.write_text("agentbox-phone\n")
    yield {**os.environ, "AGENTBOX_HELPERS_FILE": str(tmp_path / "helpers.json"),
           "AGENTBOX_COORD": str(tmp_path / "coord"), "DOCKER_HOST": f"tcp://127.0.0.1:{srv.server_port}",
           "PATH": f"{bin_dir}:{os.environ['PATH']}", "EMU_LIST": str(emus),
           "DOCKER_CALLS": str(tmp_path / "docker_calls")}
    srv.shutdown()


class Client:
    def __init__(self, env, session):
        self.p = subprocess.Popen(["python3", str(MCP)], stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                  text=True, env={**env, "AGENTBOX_SESSION": session})
        self.n = 0

    def rpc(self, method, params=None, notify=False):
        msg = {"jsonrpc": "2.0", "method": method, **({"params": params} if params is not None else {})}
        if not notify:
            self.n += 1
            msg["id"] = self.n
        self.p.stdin.write(json.dumps(msg) + "\n")
        self.p.stdin.flush()
        return None if notify else json.loads(self.p.stdout.readline())

    def call(self, tool, **args):
        r = self.rpc("tools/call", {"name": tool, "arguments": args})["result"]
        text = r["content"][0]["text"]
        return (json.loads(text) if not r.get("isError") else text), r.get("isError", False)

    def close(self):
        self.p.stdin.close()
        self.p.wait(5)


@pytest.fixture
def agents(env):
    a, b = Client(env, "travel"), Client(env, "mosaic")
    for c in (a, b):
        r = c.rpc("initialize", {"protocolVersion": "2025-06-18", "capabilities": {},
                                 "clientInfo": {"name": "t", "version": "1"}})
        assert r["result"]["protocolVersion"] == "2025-06-18" and r["result"]["serverInfo"]["name"] == "agentbox"
        c.rpc("notifications/initialized", notify=True)
    yield a, b
    a.close()
    b.close()


def test_tools_list(agents):
    a, _ = agents
    names = {t["name"] for t in a.rpc("tools/list")["result"]["tools"]}
    assert names == {"helpers", "helper_lease", "helper_release", "helper_logs", "helper_restart"}
    assert a.rpc("ping")["result"] == {}
    assert a.rpc("nope")["error"]["code"] == -32601


def test_helpers_overview(agents):
    a, _ = agents
    out, err = a.call("helpers")
    phone = next(h for h in out["helpers"] if h["short"] == "phone")
    assert not err and phone["shared"] and phone["you_may_restart_and_read_logs"]
    assert phone["status"] == "running" and phone["restarts"] == 3 and phone["oom_killed"] is True
    db = next(h for h in out["helpers"] if h["short"] == "db")
    assert db["connect"] == "tr-db:5432" and "status" not in db and out["you"].endswith("/travel")


def test_two_agents_coordinate(agents):
    a, b = agents
    got, _ = a.call("helper_lease", name="phone", minutes=20, purpose="UI tests login flow")
    assert got["granted"] and got["minutes_left"] in (19, 20)
    denied, _ = b.call("helper_lease", name="phone")
    assert not denied["granted"] and denied["holder"].endswith("/travel") and denied["purpose"] == "UI tests login flow"
    over, _ = b.call("helpers")
    assert next(h for h in over["helpers"] if h["short"] == "phone")["reserved"]["mine"] is False
    refused, _ = b.call("helper_restart", name="phone")
    assert refused["restarted"] is False and refused["reserved_by"].endswith("/travel")
    assert not any(c.startswith("POST") for c in FakeDocker.calls)
    nope, _ = b.call("helper_release", name="phone")
    assert nope["released"] is False
    renewed, _ = a.call("helper_lease", name="phone", minutes=5)
    assert renewed["granted"]
    done, _ = a.call("helper_release", name="phone")
    assert done["released"]
    now, _ = b.call("helper_lease", name="phone")
    assert now["granted"]


def test_restart_logs_and_permissions(agents):
    a, _ = agents
    r, _ = a.call("helper_restart", name="phone")
    assert r["restarted"] and "POST /containers/agentbox-phone/restart?t=10" in FakeDocker.calls
    log, _ = a.call("helper_logs", name="phone", lines=5)
    assert log["log"] == "boot completed\n" and any("tail=5" in c for c in FakeDocker.calls)
    msg, err = a.call("helper_restart", name="db")
    assert err and "no Docker access" in msg
    msg, err = a.call("helper_lease", name="watch")
    assert err and "unknown helper" in msg


def test_expired_lease_is_free(env, tmp_path):
    coord = tmp_path / "coord"
    coord.mkdir()
    (coord / "agentbox-phone.json").write_text(json.dumps({"holder": "x/old", "until": time.time() - 5}))
    r = subprocess.run(["python3", str(MCP), "lease", "phone", "10", "smoke test"], env=env,
                       capture_output=True, text=True)
    assert r.returncode == 0 and json.loads(r.stdout)["granted"]


def test_cli_check_and_emu_respects_reservation(env, tmp_path):
    other = {**env, "AGENTBOX_SESSION": "mosaic"}
    assert subprocess.run(["python3", str(MCP), "lease", "phone", "15", "manual test"], env=other).returncode == 0
    chk = subprocess.run(["python3", str(MCP), "check", "phone"], env={**env, "AGENTBOX_SESSION": "travel"},
                         capture_output=True, text=True)
    assert chk.returncode == 1 and "/mosaic" in chk.stdout
    mine = {**env, "AGENTBOX_SESSION": "travel"}
    r = subprocess.run(["bash", str(EMU), "restart", "phone"], env=mine, capture_output=True, text=True)
    assert r.returncode == 1 and "reserved by" in r.stdout
    assert not (tmp_path / "docker_calls").exists()
    r = subprocess.run(["bash", str(EMU), "restart", "phone", "--force"], env=mine, capture_output=True, text=True)
    assert r.returncode == 0 and "restart agentbox-phone" in (tmp_path / "docker_calls").read_text()
