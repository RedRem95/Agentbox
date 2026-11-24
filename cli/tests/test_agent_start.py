"""image/agent-start.sh with fake agents: which command line each case ends up with."""
import os
import re
import subprocess
from pathlib import Path

import pytest

SCRIPT = Path(__file__).resolve().parents[2] / "image" / "agent-start.sh"

# fake agent: logs its args; "--continue"/"resume --last" fail when NO_LAST is set
FAKE = """#!/bin/sh
echo "$(basename "$0") $*" >> "$LOG"
case "$*" in *--continue*|*"resume --last"*|*"--resume latest"*) [ -z "$NO_LAST" ] || exit 1 ;; esac
exit 0
"""


@pytest.fixture
def env(tmp_path):
    bin_dir = tmp_path / "bin"
    bin_dir.mkdir()
    for a in ("claude", "codex", "opencode", "gemini"):
        f = bin_dir / a
        f.write_text(FAKE)
        f.chmod(0o755)
    work = tmp_path / "src" / "my.repo"
    work.mkdir(parents=True)
    home = tmp_path / "home"
    home.mkdir()
    return {"PATH": f"{bin_dir}:/usr/bin:/bin", "HOME": str(home), "LOG": str(tmp_path / "log"),
            "_cwd": str(work), "_tmp": tmp_path}


def run(env, *args, no_last=False):
    e = {k: v for k, v in env.items() if not k.startswith("_")}
    if no_last:
        e["NO_LAST"] = "1"
    subprocess.run(["bash", str(SCRIPT), *args], env=e, cwd=env["_cwd"], check=True)
    return Path(env["LOG"]).read_text().splitlines()


def test_claude_adopts_latest_session_and_names_it(env):
    assert run(env, "claude", "x-my.repo-y") == ["claude --continue -n x-my.repo-y"]


def test_claude_new_named_session_when_nothing_to_continue(env):
    assert run(env, "claude", "master", no_last=True) == ["claude --continue -n master", "claude -n master"]


def test_claude_resumes_by_name_once_it_exists(env):
    # project dir: path with non-alphanumerics replaced by "-"
    proj = Path(env["HOME"]) / ".claude" / "projects" / re.sub(r"[^a-zA-Z0-9]", "-", env["_cwd"])
    proj.mkdir(parents=True)
    (proj / "abc.jsonl").write_text('{"type":"custom-title","customTitle":"master","sessionId":"abc"}\n')
    assert run(env, "claude", "master") == ["claude --resume master"]


def test_claude_without_resume(env):
    assert run(env, "claude", "master", "--no-resume") == ["claude -n master"]


def test_codex_resumes_by_name_if_named(env):
    idx = Path(env["HOME"]) / ".codex"
    idx.mkdir()
    (idx / "session_index.jsonl").write_text('{"id":"019d","thread_name":"master"}\n')
    assert run(env, "codex", "master") == ["codex resume master"]


def test_codex_falls_back_to_last_then_new(env):
    assert run(env, "codex", "master") == ["codex resume --last"]
    os.remove(env["LOG"])
    assert run(env, "codex", "master", no_last=True) == ["codex resume --last", "codex "]


def test_other_agents_unchanged(env):
    assert run(env, "opencode", "master", no_last=True) == ["opencode --continue", "opencode "]
