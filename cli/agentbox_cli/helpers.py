"""Hilfscontainer (Emulatoren, Datenbanken, …) als Plugins.

Ein Plugin ist eine YAML-Datei: eingebaut in agentbox_cli/plugins/, eigene in <configs>/plugins/.
Eine Config nutzt Plugins unter `helpers:`; jede Instanz ist exklusiv (gehört dem Projekt) oder
geteilt (eine Instanz für alle Projekte im Ordner, läuft solange mindestens eine Box sie braucht).
"""
from __future__ import annotations

import json
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

from ruamel.yaml import YAML

from . import config as C

BUILTIN_DIR = Path(__file__).parent / "plugins"
SHARED_PREFIX = "agentbox"           # geteilte Container: agentbox-<instanz>
SHARED_NETWORK = "agentbox-shared"   # Netz aller geteilten Hilfscontainer
SHARED_PROJECT = "agentbox-shared"   # Compose-Projekt der geteilten Hilfscontainer
COORD_VOLUME = "agentbox-coord"      # Reservierungen, gemeinsam für alle Boxen


@dataclass
class Plugin:
    name: str
    kind: str
    description: str = ""
    shareable: bool = False
    requires: list[str] = field(default_factory=list)
    defaults: dict = field(default_factory=dict)
    service: dict = field(default_factory=dict)
    volumes: dict = field(default_factory=dict)
    capabilities: dict = field(default_factory=dict)
    agent_info: str = ""
    source: str = ""


def load_plugins(config_dir: Path | None = None) -> dict[str, Plugin]:
    """Eingebaute Plugins, überschrieben von gleichnamigen in <config_dir>/plugins/."""
    plugins: dict[str, Plugin] = {}
    dirs = [BUILTIN_DIR] + ([config_dir / "plugins"] if config_dir else [])
    y = YAML(typ="safe", pure=True)
    for d in dirs:
        if not d.is_dir():
            continue
        for f in sorted(d.glob("*.yaml")) + sorted(d.glob("*.yml")):
            raw = y.load(f.read_text()) or {}
            if not raw.get("name"):
                continue
            plugins[raw["name"]] = Plugin(
                name=raw["name"], kind=raw.get("kind", "service"),
                description=raw.get("description", ""), shareable=bool(raw.get("shareable", False)),
                requires=list(raw.get("requires") or []), defaults=dict(raw.get("defaults") or {}),
                service=dict(raw.get("service") or {}), volumes=dict(raw.get("volumes") or {}),
                capabilities=dict(raw.get("capabilities") or {}), agent_info=str(raw.get("agent_info") or ""),
                source=str(f),
            )
    return plugins


@dataclass
class Helper:
    """Eine Instanz eines Plugins in einem Projekt."""
    instance: str              # Name in der Config (phone, db, …)
    container: str             # Container-/Hostname
    plugin: Plugin
    shared: bool
    params: dict               # Plugin-Defaults + Werte aus der Config
    docker_control: bool = False
    legacy: bool = False       # aus container.android_emulators übernommen

    @property
    def memory(self) -> str | None:
        v = self.params.get("memory")
        return str(v) if v else None

    @property
    def cpus(self) -> float | None:
        v = self.params.get("cpus")
        return float(v) if v else None

    def fmt(self, text: str) -> str:
        return text.replace("{host}", self.container)

    def info(self) -> dict:
        """Was die Box (Entrypoint, emu, MCP, Skill) über den Hilfscontainer wissen muss."""
        caps = self.plugin.capabilities
        adb = caps.get("adb")
        mcp = caps.get("mcp")
        return {
            "name": self.container,
            "instance": self.instance,
            "plugin": self.plugin.name,
            "kind": self.plugin.kind,
            "shared": self.shared,
            "description": self.plugin.description,
            "agent_info": self.fmt(self.plugin.agent_info),
            "adb": f"{self.container}:{adb}" if adb else None,
            "connect": self.fmt(str(caps["connect"])) if caps.get("connect") else None,
            "mcp": self.fmt(str(mcp)) if mcp else None,
            "docker_control": self.docker_control,
            "vnc_port": self.params.get("vnc_port"),
        }


def helpers_json(helpers: list[Helper]) -> str:
    return json.dumps([h.info() for h in helpers], separators=(",", ":"), ensure_ascii=False)


def resolve(cfg: Any, project: str, plugins: dict[str, Plugin]) -> tuple[list[Helper], list[str]]:
    """Hilfscontainer eines Projekts aus `helpers:` und dem alten `container.android_emulators`."""
    errors: list[str] = []
    out: list[Helper] = []
    legacy_ctl = C.get(cfg, "android.docker_control", False) is True

    # alt: container.android_emulators (Container-Namen bleiben exakt, damit Volumes erhalten bleiben)
    for i, e in enumerate(C.as_list(C.get(cfg, "container.android_emulators"))):
        if isinstance(e, str):
            e = {"name": e}
        if not e.get("name"):
            errors.append(f"android_emulators[{i}] braucht einen name")
            continue
        p = plugins["android-emulator"]
        params = {**{k: v for k, v in p.defaults.items() if k not in ("memory", "cpus")}, **dict(e)}
        out.append(Helper(instance=str(e["name"]), container=str(e["name"]), plugin=p, shared=False,
                          params=params, docker_control=legacy_ctl, legacy=True))

    raw = C.get(cfg, "helpers") or {}
    if not isinstance(raw, dict):
        errors.append("helpers muss eine Zuordnung <name>: {plugin: …} sein")
        raw = {}
    for inst, spec in raw.items():
        spec = dict(spec or {})
        pname = spec.pop("plugin", None) or str(inst)
        p = plugins.get(pname)
        if not p:
            errors.append(f"helpers.{inst}: Plugin '{pname}' gibt es nicht (verfügbar: {', '.join(sorted(plugins))})")
            continue
        shared = spec.pop("shared", False) is True
        if shared and not p.shareable:
            errors.append(f"helpers.{inst}: Plugin '{pname}' kann nicht geteilt werden")
            shared = False
        ctl = spec.pop("docker_control", None)
        ctl = (legacy_ctl if p.kind == "android-emulator" else False) if ctl is None else ctl is True
        if ctl and not p.capabilities.get("docker_control"):
            errors.append(f"helpers.{inst}: Plugin '{pname}' erlaubt keine Docker-Kontrolle")
            ctl = False
        container = str(spec.pop("container", "") or (f"{SHARED_PREFIX}-{inst}" if shared else f"{project}-{inst}"))
        out.append(Helper(instance=str(inst), container=container, plugin=p, shared=shared,
                          params={**p.defaults, **spec}, docker_control=ctl))

    seen: dict[str, str] = {}
    for h in out:
        if h.container in seen:
            errors.append(f"Container-Name {h.container} doppelt ({seen[h.container]} und {h.instance})")
        seen[h.container] = h.instance
    return out, errors
