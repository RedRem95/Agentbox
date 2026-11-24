"""Projektordner und geteilter Lebenszyklus mit nachgebautem Docker."""
import json
import os
import stat

import pytest

from agentbox_cli import config as C
from agentbox_cli import projects
from agentbox_cli.main import main
from agentbox_cli.stack import Stack

FAKE = r"""#!/bin/sh
echo "$*" >> "$CALLS"
case "$1 $2" in
  "ps -aq") [ -n "$BOXES" ] && echo "$BOXES" | python3 -c 'import json,sys;[print(b["id"]) for b in json.load(sys.stdin)]' ;;
  "inspect -f") echo "$BOXES" | python3 -c '
import json,sys
for b in json.load(sys.stdin):
    print(json.dumps(b["labels"]) + "\t" + b["status"])' ;;
  "container inspect") for n in $EXISTS; do [ "$3" = "$n" ] && exit 0; done; exit 1 ;;
  "network inspect"|"volume inspect") exit 0 ;;
  *) exit 0 ;;
esac
"""

A = "container: {name: travel}\nhelpers: {phone: {plugin: android-emulator, shared: true}}\n"
B = "container: {name: mosaic}\nhelpers: {phone: {plugin: android-emulator, shared: true}, tab: {plugin: android-emulator}}\n"


@pytest.fixture
def folder(tmp_path, monkeypatch):
    bin_dir = tmp_path / "bin"
    bin_dir.mkdir()
    d = bin_dir / "docker"
    d.write_text(FAKE)
    d.chmod(d.stat().st_mode | stat.S_IEXEC)
    monkeypatch.setenv("PATH", f"{bin_dir}{os.pathsep}{os.environ['PATH']}")
    monkeypatch.setenv("CALLS", str(tmp_path / "calls"))
    monkeypatch.setenv("HOST_HOME", str(tmp_path))
    monkeypatch.setenv("HOST_KVM", "1")
    monkeypatch.setenv("BOXES", "[]")
    monkeypatch.setenv("EXISTS", "")
    proj = tmp_path / "projects"
    proj.mkdir()
    (proj / "travel.yaml").write_text(A)
    (proj / "mosaic.yaml").write_text(B)
    (proj / "notes.yaml").write_text("just: some yaml\n")
    (proj / "travel.compose.yml").write_text("services: {}\n")
    monkeypatch.chdir(proj)
    return proj


def calls(tmp_path):
    p = tmp_path / "calls"
    return p.read_text().splitlines() if p.exists() else []


def box(project, shared, status="running", d=None):
    return {"id": project, "status": status,
            "labels": {"agentbox.project": project, "agentbox.shared": shared, "agentbox.dir": d}}


def test_discover_and_find(folder):
    assert [p.name for p in projects.discover(folder)] == ["mosaic.yaml", "travel.yaml"]
    assert projects.find(folder, "travel").name == "travel.yaml"
    assert projects.find(folder, "mosaic").name == "mosaic.yaml"
    assert projects.find(folder, "nope") is None


def test_project_option_selects_config(folder, capsys):
    assert main(["-p", "mosaic", "generate"]) == 0
    assert (folder / "mosaic.compose.yml").exists()
    with pytest.raises(SystemExit):
        main(["generate"])          # mehrere Configs, kein -p


def test_shared_started_for_first_box(folder, tmp_path):
    host = C.Host.detect()
    st = Stack.from_config(folder / "travel.yaml", host)
    msgs = projects.sync_shared(folder, host, starting=st)
    assert any("agentbox-phone läuft (genutzt von travel)" in m for m in msgs)
    up = [c for c in calls(tmp_path) if " up -d" in c]
    assert up and up[-1].endswith("up -d agentbox-phone")
    assert (folder / ".agentbox" / "shared.compose.yml").exists()


def test_shared_kept_while_another_box_uses_it(folder, tmp_path, monkeypatch):
    monkeypatch.setenv("BOXES", json.dumps([box("travel", "agentbox-phone", d=str(folder)),
                                            box("mosaic", "agentbox-phone", d=str(folder))]))
    monkeypatch.setenv("EXISTS", "agentbox-phone")
    msgs = projects.sync_shared(folder, C.Host.detect(), stopping="travel")
    assert not any("gestoppt" in m for m in msgs)
    assert any("genutzt von mosaic" in m for m in msgs)


def test_shared_stopped_when_last_box_goes(folder, tmp_path, monkeypatch):
    monkeypatch.setenv("BOXES", json.dumps([box("travel", "agentbox-phone", d=str(folder)),
                                            box("mosaic", "agentbox-phone", status="exited", d=str(folder))]))
    monkeypatch.setenv("EXISTS", "agentbox-phone")
    msgs = projects.sync_shared(folder, C.Host.detect(), stopping="travel")
    assert any("agentbox-phone gestoppt" in m for m in msgs)
    assert any(c.endswith("stop agentbox-phone") for c in calls(tmp_path))


def test_boxes_from_other_folders_dont_count(folder, tmp_path, monkeypatch):
    monkeypatch.setenv("BOXES", json.dumps([box("other", "agentbox-phone", d="/somewhere/else")]))
    monkeypatch.setenv("EXISTS", "agentbox-phone")
    msgs = projects.sync_shared(folder, C.Host.detect())
    assert any("gestoppt" in m for m in msgs)


def test_ls(folder, capsys, monkeypatch):
    monkeypatch.setenv("BOXES", json.dumps([box("travel", "agentbox-phone", d=str(folder))]))
    assert main(["ls"]) == 0
    out = capsys.readouterr().out
    assert "travel" in out and "mosaic" in out and "notes" not in out
    assert "phone (geteilt)" in out and "agentbox-phone" in out and "genutzt von travel" in out


def test_ls_reports_duplicate_names(folder, capsys):
    (folder / "travel2.yaml").write_text(A)
    assert main(["ls"]) == 1
    assert "doppelt" in capsys.readouterr().out
