import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate, useSearch } from "@tanstack/react-router";
import { useEffect, useState } from "react";
import { api } from "../api.ts";
import { ErrorAlert, Switch, useToast } from "../components.tsx";
import {
  ACCENTS,
  type Accent,
  applyAppearance,
  currentAccent,
  currentTheme,
  type Theme,
} from "../theme.ts";
import { ApiSettings, PasskeysCard, TokensSettings, WebhooksSettings } from "./Access.tsx";
import { AgentsSettings, InstructionsSettingsTab } from "./Agents.tsx";
import { RustDeskSettingsCard } from "./Desktop.tsx";
import { GitSettings } from "./Git.tsx";
import { PluginsSettings } from "./Plugins.tsx";
import { AppPortsSettingsCard } from "./Ports.tsx";
import { RunnersSettings } from "./Runners.tsx";
import { RustDeskAddressBookCard } from "./RustDeskAb.tsx";
import { TaskSettingsTab } from "./Tasks.tsx";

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
  | "runners"
  | "tokens"
  | "webhooks"
  | "api";
export const SETTINGS_TABS: SettingsTab[] = [
  "general",
  "agents",
  "instructions",
  "plugins",
  "git",
  "tasks",
  "runners",
  "tokens",
  "webhooks",
  "api",
];

function urlKey(base64: string): Uint8Array<ArrayBuffer> {
  const pad = "=".repeat((4 - (base64.length % 4)) % 4);
  const raw = atob((base64 + pad).replace(/-/g, "+").replace(/_/g, "/"));
  return Uint8Array.from(raw, (c) => c.charCodeAt(0));
}

function Notifications() {
  const toast = useToast();
  const supported = "serviceWorker" in navigator && "PushManager" in window;
  const [sub, setSub] = useState<PushSubscription | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (!supported) return;
    void navigator.serviceWorker.getRegistration("/").then(async (r) => {
      setSub((await r?.pushManager.getSubscription()) ?? null);
    });
  }, [supported]);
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
      await api.subscribe(s.toJSON());
      setSub(s);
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
    } finally {
      setBusy(false);
    }
  };
  return (
    <section className="card">
      <h2 className="h2">Notifications</h2>
      <span className="small muted">
        A notification on this device when an agent asks something. Browsers need HTTPS (or
        localhost) for this.
      </span>
      {!supported ? (
        <p className="small muted">This browser can't receive notifications.</p>
      ) : (
        <div className="check-row">
          <strong>On this device</strong>
          <Switch
            label="Notifications on this device"
            checked={sub !== null}
            onChange={(on) => void (busy ? null : on ? turnOn() : turnOff())}
          />
        </div>
      )}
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
    </section>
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
  const { tab = "general", plugin } = useSearch({ from: "/settings" });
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
            ["runners", "Runners"],
            ["tokens", "Tokens"],
            ["webhooks", "Webhooks"],
            ["api", "API & MCP"],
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
      {tab === "runners" && <RunnersSettings />}
      {tab === "tokens" && <TokensSettings />}
      {tab === "webhooks" && <WebhooksSettings />}
      {tab === "api" && <ApiSettings />}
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
