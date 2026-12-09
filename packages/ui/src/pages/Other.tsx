import {
  PUSH_EVENT_LABELS,
  PUSH_EVENTS,
  type PushDevice,
  type PushDevicePatch,
} from "@agentbox/shared";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate, useSearch } from "@tanstack/react-router";
import { useEffect, useState } from "react";
import { api } from "../api.ts";
import { useInstall } from "../app.ts";
import { ago, ErrorAlert, Icon, Switch, useToast } from "../components.tsx";
import {
  ACCENTS,
  type Accent,
  applyAppearance,
  currentAccent,
  currentTheme,
  type Theme,
} from "../theme.ts";
import { AboutSettings } from "./About.tsx";
import { ApiSettings, PasskeysCard, TokensSettings, WebhooksSettings } from "./Access.tsx";
import { AgentsSettings, InstructionsSettingsTab } from "./Agents.tsx";
import { RustDeskSettingsCard } from "./Desktop.tsx";
import { GitSettings } from "./Git.tsx";
import { KnowledgeSettings } from "./Knowledge.tsx";
import { PluginsSettings } from "./Plugins.tsx";
import { AppPortsSettingsCard } from "./Ports.tsx";
import { RunnersSettings } from "./Runners.tsx";
import { RustDeskAddressBookCard } from "./RustDeskAb.tsx";
import { TaskSettingsTab } from "./Tasks.tsx";
import { TemplatesSettings } from "./Templates.tsx";

function Appearance() {
  const [theme, setTheme] = useState<Theme>(currentTheme());
  const [accent, setAccent] = useState<Accent>(currentAccent());
  const pick = (t: Theme, a: Accent) => {
    setTheme(t);
    setAccent(a);
    applyAppearance(t, a);
  };
  return (
    <section className="card">
      <h2 className="h2">Appearance</h2>
      <span className="label">Theme</span>
      <fieldset className="tabs">
        <legend className="sr-only">Theme</legend>
        {(["dark", "light"] as const).map((t) => (
          <button
            key={t}
            type="button"
            className="tab"
            aria-pressed={theme === t}
            onClick={() => pick(t, accent)}
          >
            {t === "dark" ? "Dark" : "Light"}
          </button>
        ))}
      </fieldset>
      <span className="label">Accent</span>
      <fieldset className="tabs">
        <legend className="sr-only">Accent</legend>
        {ACCENTS.map((a) => (
          <button
            key={a.id}
            type="button"
            className="tab"
            aria-pressed={accent === a.id}
            onClick={() => pick(theme, a.id)}
          >
            {a.label}
          </button>
        ))}
      </fieldset>
      <span className="small muted">Stored in this browser.</span>
    </section>
  );
}

export type SettingsTab =
  | "general"
  | "agents"
  | "instructions"
  | "plugins"
  | "git"
  | "tasks"
  | "templates"
  | "knowledge"
  | "runners"
  | "tokens"
  | "webhooks"
  | "api"
  | "about";
export const SETTINGS_TABS: SettingsTab[] = [
  "general",
  "agents",
  "instructions",
  "plugins",
  "git",
  "tasks",
  "templates",
  "knowledge",
  "runners",
  "tokens",
  "webhooks",
  "api",
  "about",
];

function urlKey(base64: string): Uint8Array<ArrayBuffer> {
  const pad = "=".repeat((4 - (base64.length % 4)) % 4);
  const raw = atob((base64 + pad).replace(/-/g, "+").replace(/_/g, "/"));
  return Uint8Array.from(raw, (c) => c.charCodeAt(0));
}

/** The ID the server gives this subscription (a hash of its endpoint). */
async function deviceIdOf(endpoint: string): Promise<string> {
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(endpoint));
  return [...new Uint8Array(d)]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("")
    .slice(0, 16);
}

const NOT_SECURE =
  "This page isn't on HTTPS (or localhost), so the browser allows neither notifications nor installing agentbox as an app. Put agentbox behind HTTPS, for example with Caddy or Tailscale serve.";

/** Installing agentbox as an app: how, for this browser. */
function AppCard() {
  const { way, install } = useInstall();
  return (
    <section className="card">
      <h2 className="h2">App</h2>
      <span className="small muted">
        agentbox opens in its own window, with its icon on the home screen and the number of open
        questions on it.
      </span>
      {way === "installed" && <p className="small">You're using the app.</p>}
      {way === "insecure" && <div className="alert alert-warn small">{NOT_SECURE}</div>}
      {way === "prompt" && (
        <div className="actions">
          <button type="button" className="btn btn-p" onClick={() => void install()}>
            Install agentbox
          </button>
        </div>
      )}
      {way === "ios" && (
        <p className="small">
          In Safari: tap Share, then <strong>Add to Home Screen</strong>. On an iPhone,
          notifications only arrive in the app from the home screen (iOS 16.4 or later).
        </p>
      )}
      {way === "menu" && (
        <p className="small">
          Use <strong>Install</strong> or <strong>Add to Home screen</strong> in the browser's menu.
          If it's missing, the browser can't install web apps, or agentbox is installed already.
        </p>
      )}
    </section>
  );
}

function Notifications() {
  const toast = useToast();
  const qc = useQueryClient();
  const secure = window.isSecureContext;
  const supported = secure && "serviceWorker" in navigator && "PushManager" in window;
  const [sub, setSub] = useState<PushSubscription | null>(null);
  const [mine, setMine] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const devices = useQuery({ queryKey: ["push-devices"], queryFn: api.pushDevices });
  useEffect(() => {
    if (!supported) return;
    void navigator.serviceWorker.getRegistration("/").then(async (r) => {
      const s = (await r?.pushManager.getSubscription()) ?? null;
      setSub(s);
      setMine(s ? await deviceIdOf(s.endpoint) : null);
    });
  }, [supported]);
  const refresh = () => qc.invalidateQueries({ queryKey: ["push-devices"] });
  const turnOn = async () => {
    setBusy(true);
    try {
      if ((await Notification.requestPermission()) !== "granted") {
        throw new Error("The browser didn't allow notifications.");
      }
      const reg = await navigator.serviceWorker.register("/sw.js", { scope: "/" });
      await navigator.serviceWorker.ready;
      const { publicKey } = await api.push();
      const s = await reg.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: urlKey(publicKey),
      });
      const d = await api.subscribe(s.toJSON());
      setSub(s);
      setMine(d.id);
      await refresh();
      toast("Notifications are on for this device.");
    } catch (e) {
      toast((e as Error).message, true);
    } finally {
      setBusy(false);
    }
  };
  const turnOff = async () => {
    if (!sub) return;
    setBusy(true);
    try {
      await api.unsubscribe(sub.endpoint);
      await sub.unsubscribe();
      setSub(null);
      setMine(null);
      await refresh();
    } finally {
      setBusy(false);
    }
  };
  const patch = async (d: PushDevice, p: PushDevicePatch) => {
    try {
      await api.updatePushDevice(d.id, p);
      await refresh();
    } catch (e) {
      toast((e as Error).message, true);
    }
  };
  const list = devices.data ?? [];
  const here = list.find((d) => d.id === mine) ?? null;
  const others = list.filter((d) => d.id !== mine);
  return (
    <section className="card">
      <h2 className="h2">Notifications</h2>
      <span className="small muted">
        Each device picks what it hears about. Where the browser allows it, questions can be
        answered right from the notification.
      </span>
      {!secure ? (
        <div className="alert alert-warn small">{NOT_SECURE}</div>
      ) : !supported ? (
        <p className="small muted">This browser can't receive notifications.</p>
      ) : (
        <div className="check-row">
          <strong className="grow">On this device</strong>
          <Switch
            label="Notifications on this device"
            checked={sub !== null}
            onChange={(on) => void (busy ? null : on ? turnOn() : turnOff())}
          />
        </div>
      )}
      {here && <DeviceChoices d={here} onChange={(p) => void patch(here, p)} />}
      {sub && (
        <div className="actions">
          <button
            type="button"
            className="btn"
            onClick={async () => toast(`Sent to ${(await api.testPush()).sent} devices.`)}
          >
            Send a test
          </button>
        </div>
      )}
      {others.length > 0 && (
        <div className="stack" style={{ gap: 0 }}>
          <span className="label">Other devices</span>
          {others.map((d) => (
            <OtherDevice key={d.id} d={d} onChange={(p) => void patch(d, p)} onRemoved={refresh} />
          ))}
        </div>
      )}
    </section>
  );
}

function DeviceChoices({ d, onChange }: { d: PushDevice; onChange: (p: PushDevicePatch) => void }) {
  return (
    <div className="stack" style={{ gap: 0 }}>
      {PUSH_EVENTS.map((e) => (
        <div key={e} className="check-row">
          <span className="grow">{PUSH_EVENT_LABELS[e]}</span>
          <Switch
            label={PUSH_EVENT_LABELS[e]}
            checked={d.events.includes(e)}
            onChange={(on) =>
              onChange({ events: on ? [...d.events, e] : d.events.filter((x) => x !== e) })
            }
          />
        </div>
      ))}
      <div className="check-row">
        <span className="stack grow">
          <strong>Without text</strong>
          <span className="small muted">
            Only the project and that it needs you, no buttons. Notifications go through the browser
            maker's push service (end-to-end encrypted).
          </span>
        </span>
        <Switch
          label="Notifications without text"
          checked={d.private}
          onChange={(on) => onChange({ private: on })}
        />
      </div>
    </div>
  );
}

function OtherDevice({
  d,
  onChange,
  onRemoved,
}: {
  d: PushDevice;
  onChange: (p: PushDevicePatch) => void;
  onRemoved: () => void;
}) {
  const toast = useToast();
  const [open, setOpen] = useState(false);
  return (
    <div className="check-row" style={{ flexDirection: "column", alignItems: "stretch" }}>
      <div className="inline" style={{ gap: 10 }}>
        <span className="stack grow" style={{ gap: 2 }}>
          <strong>{d.device}</strong>
          <span className="small muted">
            {d.events.length === PUSH_EVENTS.length
              ? "Everything"
              : `${d.events.length} of ${PUSH_EVENTS.length} events`}
            {d.private ? " · without text" : ""} · since {ago(d.createdAt)}
          </span>
        </span>
        <button type="button" className="btn" onClick={() => setOpen(!open)}>
          {open ? "Done" : "Change"}
        </button>
        <button
          type="button"
          className="icon-btn"
          aria-label={`Stop notifications to ${d.device}`}
          title="Stop notifications to this device"
          onClick={async () => {
            if (!confirm(`Stop notifications to ${d.device}?`)) return;
            try {
              await api.removePushDevice(d.id);
              onRemoved();
            } catch (e) {
              toast((e as Error).message, true);
            }
          }}
        >
          <Icon name="trash" size={16} />
        </button>
      </div>
      {open && <DeviceChoices d={d} onChange={onChange} />}
    </div>
  );
}

function SshKeys() {
  const qc = useQueryClient();
  const toast = useToast();
  const keys = useQuery({ queryKey: ["ssh-keys"], queryFn: api.sshKeys });
  const [text, setText] = useState("");
  const [error, setError] = useState<unknown>(null);
  useEffect(() => {
    if (keys.data) setText(keys.data.keys);
  }, [keys.data]);
  return (
    <section className="card">
      <h2 className="h2">SSH keys</h2>
      <span className="small muted">
        Public keys that may log in to every box as dev. One per line.
      </span>
      <ErrorAlert error={error} />
      <textarea
        className="area"
        rows={4}
        aria-label="SSH keys"
        spellCheck={false}
        placeholder="ssh-ed25519 AAAA… you@laptop"
        value={text}
        onChange={(e) => setText(e.target.value)}
      />
      <div className="actions">
        <button
          type="button"
          className="btn"
          disabled={!keys.data || text === keys.data.keys}
          onClick={async () => {
            setError(null);
            try {
              qc.setQueryData(["ssh-keys"], await api.setSshKeys(text));
              toast("SSH keys saved. Running boxes use them after a recreate.");
            } catch (e) {
              setError(e);
            }
          }}
        >
          Save
        </button>
      </div>
    </section>
  );
}

export function SettingsPage() {
  const { tab = "general", plugin, vault, note } = useSearch({ from: "/settings" });
  const navigate = useNavigate();
  return (
    <div className="page">
      <h1 className="h1">Settings</h1>
      <div role="tablist" aria-label="Settings sections" className="ptabs">
        {(
          [
            ["general", "General"],
            ["agents", "Agents"],
            ["instructions", "Instructions & files"],
            ["plugins", "Plugins"],
            ["git", "Git"],
            ["tasks", "Tasks"],
            ["templates", "Templates"],
            ["knowledge", "Knowledge"],
            ["runners", "Runners"],
            ["tokens", "Tokens"],
            ["webhooks", "Webhooks"],
            ["api", "API & MCP"],
            ["about", "About"],
          ] as const
        ).map(([id, label]) => (
          <button
            key={id}
            type="button"
            role="tab"
            aria-selected={tab === id}
            className="ptab"
            onClick={() =>
              navigate({ to: "/settings", search: id === "general" ? {} : { tab: id } })
            }
          >
            {label}
          </button>
        ))}
      </div>
      {tab === "general" && <GeneralSettings />}
      {tab === "agents" && <AgentsSettings />}
      {tab === "instructions" && <InstructionsSettingsTab />}
      {tab === "plugins" && <PluginsSettings selected={plugin} />}
      {tab === "git" && <GitSettings />}
      {tab === "tasks" && <TaskSettingsTab />}
      {tab === "templates" && <TemplatesSettings />}
      {tab === "knowledge" && <KnowledgeSettings vault={vault} note={note} />}
      {tab === "runners" && <RunnersSettings />}
      {tab === "tokens" && <TokensSettings />}
      {tab === "webhooks" && <WebhooksSettings />}
      {tab === "api" && <ApiSettings />}
      {tab === "about" && <AboutSettings />}
    </div>
  );
}

function GeneralSettings() {
  const qc = useQueryClient();
  const auth = useQuery({ queryKey: ["auth"], queryFn: api.authState });
  return (
    <div className="grid2">
      <Appearance />
      <Notifications />
      <AppCard />
      <SshKeys />
      <AppPortsSettingsCard />
      <div className="col">
        <RustDeskSettingsCard />
        <RustDeskAddressBookCard />
      </div>
      <div className="stack" style={{ gap: 16 }}>
        <PasskeysCard user={auth.data?.user?.name} />
        <div className="actions">
          <button
            type="button"
            className="btn"
            onClick={async () => {
              await api.logout();
              qc.clear();
              await qc.invalidateQueries();
            }}
          >
            Sign out
          </button>
        </div>
      </div>
    </div>
  );
}
