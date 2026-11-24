"""Mehrere Projekte (Configs) in einem Ordner und die geteilten Hilfscontainer zwischen ihnen.

Geteilte Hilfscontainer laufen in einem eigenen Compose-Projekt (agentbox-shared). Wer sie braucht,
steht als Label an den Boxen (agentbox.shared). Läuft keine Box mehr, die einen braucht, wird er
gestoppt – seine Daten bleiben im Volume.
"""
from __future__ import annotations

import json
from dataclasses import dataclass
from pathlib import Path

from ruamel.yaml import YAML

from . import compose, docker
from . import config as C
from . import helpers as H
from .stack import Stack

CONFIG_KEYS = {"repos", "container", "agents", "helpers", "layout", "packages"}


def discover(directory: Path) -> list[Path]:
    """Alle agentbox-Configs in einem Ordner (keine Compose-Dateien, keine Plugins)."""
    out = []
    y = YAML(typ="safe", pure=True)
    for f in sorted(list(directory.glob("*.yaml")) + list(directory.glob("*.yml"))):
        if f.name.endswith((".compose.yml", ".compose.yaml")) or f.name.startswith("."):
            continue
        try:
            data = y.load(f.read_text())
        except Exception:  # noqa: BLE001 – kaputte/fremde YAML-Dateien einfach überspringen
            continue
        if isinstance(data, dict) and CONFIG_KEYS & set(data):
            out.append(f.resolve())
    return out


def project_name(path: Path) -> str:
    try:
        cfg = C.load(path)
    except Exception:  # noqa: BLE001
        return path.stem
    return str(C.get(cfg, "container.name", "agentbox"))


def find(directory: Path, name: str) -> Path | None:
    """Config zu einem Projektnamen (container.name) oder Dateinamen ohne Endung."""
    matches = [p for p in discover(directory) if project_name(p) == name or p.stem == name]
    return matches[0] if len(matches) == 1 else None


@dataclass
class Box:
    project: str
    status: str          # running, exited, restarting, …
    shared: set[str]
    directory: str

    @property
    def active(self) -> bool:
        return self.status in ("running", "restarting")


def boxes() -> list[Box]:
    """Alle agentbox-Boxen auf diesem Docker-Host (über ihre Labels)."""
    ids = docker.out("ps", "-aq", "--filter", "label=agentbox.project").split()
    if not ids:
        return []
    out = []
    raw = docker.out("inspect", "-f", '{{json .Config.Labels}}\t{{.State.Status}}', *ids)
    for line in raw.splitlines():
        labels_json, _, status = line.rpartition("\t")
        labels = json.loads(labels_json or "{}") or {}
        out.append(Box(project=labels.get("agentbox.project", "?"), status=status,
                       shared={s for s in labels.get("agentbox.shared", "").split(",") if s},
                       directory=labels.get("agentbox.dir", "")))
    return out


def shared_compose_path(directory: Path) -> Path:
    return directory / ".agentbox" / "shared.compose.yml"


def ensure_shared_infra() -> None:
    """Netz der geteilten Hilfscontainer und Volume für Reservierungen (bleiben bestehen)."""
    if docker.run("network", "inspect", H.SHARED_NETWORK, check=False, quiet=True).returncode != 0:
        docker.run("network", "create", H.SHARED_NETWORK, quiet=True)
    if docker.run("volume", "inspect", H.COORD_VOLUME, check=False, quiet=True).returncode != 0:
        docker.run("volume", "create", H.COORD_VOLUME, quiet=True)


def sync_shared(directory: Path, host: C.Host, *, starting: Stack | None = None,
                stopping: str | None = None) -> list[str]:
    """Geteilte Hilfscontainer an die laufenden Boxen anpassen: gebrauchte starten, ungenutzte
    stoppen. -> Meldungen. Wirft RuntimeError bei widersprüchlichen Definitionen."""
    stacks = [Stack.from_config(p, host) for p in discover(directory)]
    if starting and all(s.cfg_path != starting.cfg_path for s in stacks):
        stacks.append(starting)
    defs, errors = compose.shared_definitions(stacks)
    if errors:
        raise RuntimeError("\n".join(errors))

    needed: set[str] = set()
    users: dict[str, list[str]] = {}
    for b in boxes():
        if b.active and b.project != stopping and b.directory == str(directory):
            for s in b.shared:
                needed.add(s)
                users.setdefault(s, []).append(b.project)
    if starting:
        for h in starting.shared_helpers:
            needed.add(h.container)
            users.setdefault(h.container, []).append(starting.name)
    needed &= set(defs)
    msgs = []
    if not host.kvm:
        for name in sorted(needed):
            if "kvm" in defs[name][0].plugin.requires and not docker.exists(name):
                needed.discard(name)
                msgs.append(f"/dev/kvm fehlt – geteilter {name} wird ausgelassen")

    if not defs:
        return msgs
    ensure_shared_infra()
    kvm_gid = host.kvm_gid
    path = compose.dump(compose.build_shared(defs, set(defs), kvm_gid), shared_compose_path(directory),
                        "allen Configs im Ordner (geteilte Hilfscontainer)")
    host.chown(path.parent)
    host.chown(path)
    if needed:
        docker.compose(path, "up", "-d", *sorted(needed))
        for n in sorted(needed):
            msgs.append(f"geteilt: {n} läuft (genutzt von {', '.join(sorted(set(users.get(n, []))))})")
    unused = [n for n in sorted(defs) if n not in needed and docker.exists(n)]
    if unused:
        docker.compose(path, "stop", *unused, check=False)
        for n in unused:
            msgs.append(f"geteilt: {n} gestoppt (keine Box braucht ihn mehr, Daten bleiben)")
    return msgs
