import json

import pytest

from agentbox_cli import compose
from agentbox_cli import config as C
from agentbox_cli import helpers as H
from agentbox_cli.stack import Stack

HOST = dict(uid=1000, gid=1000, kvm=True, sudo_uid=None, sudo_gid=None, kvm_gid=103, docker_gid=998)

POSTGRES = """
name: postgres
kind: service
description: PostgreSQL for tests
shareable: true
defaults: {memory: 512m, cpus: 1}
service:
  image: postgres:16
  environment: {POSTGRES_PASSWORD: agentbox}
volumes: {data: /var/lib/postgresql/data}
capabilities: {docker_control: optional, connect: "{host}:5432"}
agent_info: "PostgreSQL at {host}:5432"
"""


def stack(tmp_path, text, name="agentbox.yaml"):
    p = tmp_path / name
    p.write_text(text)
    return Stack.from_config(p, C.Host(home=tmp_path, **HOST))


def test_builtin_plugin_is_loaded():
    p = H.load_plugins()["android-emulator"]
    assert p.kind == "android-emulator" and p.shareable and p.capabilities["adb"] == 5555


def test_own_plugin_folder_overrides_and_adds(tmp_path):
    (tmp_path / "plugins").mkdir()
    (tmp_path / "plugins" / "postgres.yaml").write_text(POSTGRES)
    ps = H.load_plugins(tmp_path)
    assert set(ps) >= {"android-emulator", "postgres"}


def test_helpers_exclusive_and_shared_naming(tmp_path):
    st = stack(tmp_path, """
container: {name: travel}
helpers:
  phone: {plugin: android-emulator, shared: true, cpus: 3}
  tablet: {plugin: android-emulator, device: Pixel C}
""")
    by = {h.instance: h for h in st.helpers}
    assert by["phone"].container == "agentbox-phone" and by["phone"].shared
    assert by["tablet"].container == "travel-tablet" and not by["tablet"].shared
    assert by["tablet"].params["memory"] == "4608m"       # Plugin-Default
    assert [e.name for e in st.emulators] == ["agentbox-phone", "travel-tablet"]


def test_legacy_android_emulators_keep_names(tmp_path):
    st = stack(tmp_path, "android: {docker_control: true}\ncontainer:\n  name: tb\n"
                         "  android_emulators: [{name: tb-phone, cpus: 3}]\n")
    h = st.helpers[0]
    assert h.container == "tb-phone" and h.legacy and h.docker_control and h.memory is None


def test_resolve_errors(tmp_path):
    st = stack(tmp_path, "helpers:\n  x: {plugin: nope}\n  y: {plugin: android-emulator, container: c}\n"
                         "  z: {plugin: android-emulator, container: c}\n")
    assert any("nope" in e for e in st.errors) and any("doppelt" in e for e in st.errors)


def test_compose_with_shared_and_generic_helpers(tmp_path):
    (tmp_path / "plugins").mkdir()
    (tmp_path / "plugins" / "postgres.yaml").write_text(POSTGRES)
    st = stack(tmp_path, """
container: {name: travel}
helpers:
  phone: {plugin: android-emulator, shared: true, docker_control: true}
  db: {plugin: postgres, docker_control: true, env: {POSTGRES_DB: app}}
""")
    doc, side, _ = compose.build(st, set())
    assert "agentbox-phone" not in doc["services"]              # geteilt -> eigenes Compose-Projekt
    db = doc["services"]["travel-db"]
    assert db["image"] == "postgres:16" and db["networks"] == ["stack"]
    assert "POSTGRES_PASSWORD=agentbox" in db["environment"] and "POSTGRES_DB=app" in db["environment"]
    assert db["volumes"] == ["travel-db-data:/var/lib/postgresql/data"] and db["mem_limit"] == "512m"
    box = doc["services"]["agentbox"]
    assert box["networks"] == ["stack", "shared", "ctl"]
    assert doc["networks"]["shared"] == {"name": "agentbox-shared", "external": True}
    assert box["labels"]["agentbox.shared"] == "agentbox-phone"
    info = json.loads(next(e for e in box["environment"] if e.startswith("AGENTBOX_HELPERS="))
                      .split("=", 1)[1].replace("$$", "$"))
    assert {i["name"] for i in info} == {"agentbox-phone", "travel-db"}
    assert next(i for i in info if i["name"] == "travel-db")["connect"] == "travel-db:5432"
    proxy = " ".join(doc["services"]["travel-dockerproxy"]["command"])
    assert "agentbox\\-phone" in proxy and "travel\\-db" in proxy   # beide kontrollierbar
    assert side == ["travel-db", "travel-dockerproxy"]
    assert doc["volumes"]["agentbox-coord"] == {"name": "agentbox-coord", "external": True}


def test_shared_definitions_conflict(tmp_path):
    a = stack(tmp_path, "container: {name: a}\nhelpers: {phone: {plugin: android-emulator, shared: true}}\n", "a.yaml")
    b = stack(tmp_path, "container: {name: b}\nhelpers: {phone: {plugin: android-emulator, shared: true, cpus: 4}}\n",
              "b.yaml")
    c = stack(tmp_path, "container: {name: c}\nhelpers: {phone: {plugin: android-emulator, shared: true}}\n", "c.yaml")
    defs, errors = compose.shared_definitions([a, c])
    assert list(defs) == ["agentbox-phone"] and not errors
    _, errors = compose.shared_definitions([a, b])
    assert errors and "unterschiedlich" in errors[0]


def test_build_shared(tmp_path):
    a = stack(tmp_path, "container: {name: a}\nhelpers: {phone: {plugin: android-emulator, shared: true, vnc_port: 6090}}\n")
    defs, _ = compose.shared_definitions([a])
    doc = compose.build_shared(defs, {"agentbox-phone"}, 103)
    svc = doc["services"]["agentbox-phone"]
    assert doc["name"] == "agentbox-shared" and svc["networks"] == ["shared"]
    assert svc["ports"] == ["127.0.0.1:6090:6080"] and svc["group_add"] == ["103"]
    assert doc["volumes"] == {"agentbox-phone-data": {"name": "agentbox-phone-data"}}


@pytest.mark.parametrize("bad", ["helpers: [a, b]\n", "helpers: {x: {plugin: android-emulator, shared: true}}\n"])
def test_unshareable_and_wrong_types(tmp_path, bad):
    (tmp_path / "plugins").mkdir()
    (tmp_path / "plugins" / "android.yaml").write_text("name: android-emulator\nkind: android-emulator\nshareable: false\n")
    st = stack(tmp_path, bad)
    assert st.errors
