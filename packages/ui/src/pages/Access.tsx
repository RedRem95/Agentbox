import {
  ANSWER_RIGHT_LABELS,
  ANSWER_RIGHTS,
  type AnswerRight,
  TOKEN_RIGHT_LABELS,
  TOKEN_RIGHTS,
  type Token,
  type TokenRight,
  WEBHOOK_EVENT_LABELS,
  WEBHOOK_EVENTS,
  type Webhook,
  type WebhookEvent,
  type WebhookInput,
} from "@agentbox/shared";
import { startAuthentication, startRegistration } from "@simplewebauthn/browser";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { api } from "../api.ts";
import { ago, ErrorAlert, Field, Sheet, Spinner, Switch, useToast } from "../components.tsx";
import { Copyable } from "./Box.tsx";

const EXPIRY: [string, number | null][] = [
  ["Never", null],
  ["30 days", 30],
  ["90 days", 90],
  ["1 year", 365],
];

function rightsText(t: Token): string {
  if (t.rights.includes("manage")) return "Full access";
  return t.rights.map((r) => TOKEN_RIGHT_LABELS[r]).join(" · ");
}

/** Projects picker: all projects, or the ones switched on. */
function ProjectsPicker({
  value,
  onChange,
}: {
  value: string[] | null;
  onChange: (v: string[] | null) => void;
}) {
  const projects = useQuery({ queryKey: ["projects"], queryFn: api.projects });
  return (
    <div className="stack" style={{ gap: 0 }}>
      <div className="check-row">
        <span className="stack">
          <strong>All projects</strong>
          <span className="small muted">Also projects created later.</span>
        </span>
        <Switch
          label="All projects"
          checked={value === null}
          onChange={(all) => onChange(all ? null : [])}
        />
      </div>
      {value !== null &&
        projects.data?.map((p) => (
          <div key={p.id} className="check-row">
            <span className="stack">
              <strong>{p.name}</strong>
              <span className="small muted mono">{p.id}</span>
            </span>
            <Switch
              label={p.name}
              checked={value.includes(p.id)}
              onChange={(on) => onChange(on ? [...value, p.id] : value.filter((x) => x !== p.id))}
            />
          </div>
        ))}
    </div>
  );
}

// ---------------------------------------------------------------- tokens

export function TokensSettings() {
  const qc = useQueryClient();
  const toast = useToast();
  const tokens = useQuery({ queryKey: ["tokens"], queryFn: api.tokens });
  const [creating, setCreating] = useState(false);
  const [secret, setSecret] = useState<{ name: string; value: string } | null>(null);
  if (tokens.isPending) return <Spinner />;
  if (tokens.isError) return <ErrorAlert error={tokens.error} />;
  return (
    <div className="stack" style={{ gap: 16 }}>
      <section className="card">
        <div className="head">
          <div className="stack">
            <h2 className="h2">API tokens</h2>
            <span className="small muted">
              For external agents, scripts and the CLI. What a token may do is fixed when it is
              created; projects can narrow what it may answer.
            </span>
          </div>
          <div className="actions">
            <button type="button" className="btn btn-p" onClick={() => setCreating(true)}>
              New token
            </button>
          </div>
        </div>
        {secret && (
          <div className="alert alert-info stack" style={{ gap: 8 }}>
            <strong>Token {secret.name} created. Copy it now: it is not shown again.</strong>
            <Copyable label="Token" value={secret.value} />
          </div>
        )}
        {tokens.data.length === 0 && <p className="muted">No tokens yet.</p>}
        {tokens.data.map((t) => (
          <div key={t.id} className="check-row" style={{ alignItems: "center" }}>
            <span className="stack grow" style={{ gap: 2 }}>
              <strong>{t.name}</strong>
              <span className="small">{rightsText(t)}</span>
              <span className="small muted">
                Answers: {ANSWER_RIGHT_LABELS[t.answers].toLowerCase()} ·{" "}
                {t.projects ? t.projects.join(", ") : "all projects"} ·{" "}
                {t.lastUsedAt ? `used ${ago(t.lastUsedAt)}` : "never used"}
                {t.expiresAt ? ` · expires ${new Date(t.expiresAt).toLocaleDateString()}` : ""}
              </span>
            </span>
            <button
              type="button"
              className="btn"
              onClick={async () => {
                if (!confirm(`Revoke ${t.name}? Whatever uses it stops working at once.`)) return;
                try {
                  await api.revokeToken(t.id);
                  await qc.invalidateQueries({ queryKey: ["tokens"] });
                  toast(`${t.name} revoked`);
                } catch (e) {
                  toast((e as Error).message, true);
                }
              }}
            >
              Revoke
            </button>
          </div>
        ))}
      </section>
      {creating && (
        <TokenSheet
          onClose={() => setCreating(false)}
          onCreated={(name, value) => {
            setCreating(false);
            setSecret({ name, value });
          }}
        />
      )}
    </div>
  );
}

function TokenSheet({
  onClose,
  onCreated,
}: {
  onClose: () => void;
  onCreated: (name: string, secret: string) => void;
}) {
  const qc = useQueryClient();
  const [name, setName] = useState("");
  const [rights, setRights] = useState<TokenRight[]>(["read"]);
  const [answers, setAnswers] = useState<AnswerRight>("options");
  const [projects, setProjects] = useState<string[] | null>(null);
  const [expires, setExpires] = useState<number | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);
  const full = rights.includes("manage");
  const toggle = (r: TokenRight, on: boolean) =>
    setRights(on ? [...rights, r] : rights.filter((x) => x !== r));
  return (
    <Sheet
      title="New token"
      onClose={onClose}
      footer={
        <>
          <button type="button" className="btn" onClick={onClose}>
            Cancel
          </button>
          <button
            type="button"
            className="btn btn-p"
            disabled={busy || !name.trim() || !rights.length || projects?.length === 0}
            onClick={async () => {
              setBusy(true);
              setError(null);
              try {
                const t = await api.createToken({
                  name,
                  rights,
                  answers,
                  projects,
                  expiresInDays: expires,
                });
                await qc.invalidateQueries({ queryKey: ["tokens"] });
                onCreated(t.name, t.secret);
              } catch (e) {
                setError(e);
              } finally {
                setBusy(false);
              }
            }}
          >
            Create token
          </button>
        </>
      }
    >
      <div className="stack" style={{ gap: 18 }}>
        <Field label="Name" hint="Shown in the audit log next to everything the token does.">
          {(id) => (
            <input
              id={id}
              className="input"
              value={name}
              placeholder="assistant"
              onChange={(e) => setName(e.target.value)}
            />
          )}
        </Field>
        <div className="stack" style={{ gap: 0 }}>
          <span className="label">May</span>
          {TOKEN_RIGHTS.map((r) => (
            <div key={r} className="check-row">
              <span className="stack">
                <strong>{TOKEN_RIGHT_LABELS[r]}</strong>
                {r === "manage" && (
                  <span className="small muted">
                    Includes everything above. Tokens, passkeys and webhooks stay with you.
                  </span>
                )}
              </span>
              <Switch
                label={TOKEN_RIGHT_LABELS[r]}
                checked={rights.includes(r) || (full && r !== "manage")}
                onChange={(on) => toggle(r, on)}
              />
            </div>
          ))}
        </div>
        <div className="stack" style={{ gap: 6 }}>
          <span className="label">May answer questions</span>
          <fieldset className="tabs">
            <legend className="sr-only">May answer</legend>
            {ANSWER_RIGHTS.map((a) => (
              <button
                key={a}
                type="button"
                className="tab"
                aria-pressed={answers === a}
                onClick={() => setAnswers(a)}
              >
                {ANSWER_RIGHT_LABELS[a]}
              </button>
            ))}
          </fieldset>
          <span className="small muted">
            Questions an agent marks as needing a human are never answered by a token.
          </span>
        </div>
        <div className="stack" style={{ gap: 6 }}>
          <span className="label">Projects</span>
          <ProjectsPicker value={projects} onChange={setProjects} />
        </div>
        <div className="stack" style={{ gap: 6 }}>
          <span className="label">Expires</span>
          <fieldset className="tabs">
            <legend className="sr-only">Expires</legend>
            {EXPIRY.map(([label, days]) => (
              <button
                key={label}
                type="button"
                className="tab"
                aria-pressed={expires === days}
                onClick={() => setExpires(days)}
              >
                {label}
              </button>
            ))}
          </fieldset>
        </div>
        <ErrorAlert error={error} />
      </div>
    </Sheet>
  );
}

/** In a project: tokens that reach it, and what each may answer here. */
export function ProjectTokensCard({ project }: { project: string }) {
  const qc = useQueryClient();
  const toast = useToast();
  const list = useQuery({
    queryKey: ["project-tokens", project],
    queryFn: () => api.projectTokens(project),
  });
  return (
    <section className="card">
      <h2 className="h2">Tokens</h2>
      <span className="small muted">
        API tokens that reach this project. You can narrow what they may answer here, never widen
        it.
      </span>
      {list.data?.length === 0 && <p className="muted">No token reaches this project.</p>}
      {list.data?.map((pt) => (
        <div key={pt.token.id} className="stack" style={{ gap: 6, paddingTop: 10 }}>
          <strong>
            {pt.token.name}{" "}
            <span className="small muted">
              token allows: {ANSWER_RIGHT_LABELS[pt.token.answers].toLowerCase()}
            </span>
          </strong>
          <fieldset className="tabs">
            <legend className="sr-only">May answer in this project</legend>
            {ANSWER_RIGHTS.filter(
              (a) => ANSWER_RIGHTS.indexOf(a) <= ANSWER_RIGHTS.indexOf(pt.token.answers),
            ).map((a) => (
              <button
                key={a}
                type="button"
                className="tab"
                aria-pressed={pt.effective === a}
                onClick={async () => {
                  try {
                    const next = await api.setProjectTokenLimit(
                      project,
                      pt.token.id,
                      a === pt.token.answers ? null : a,
                    );
                    qc.setQueryData(["project-tokens", project], next);
                  } catch (e) {
                    toast((e as Error).message, true);
                  }
                }}
              >
                {ANSWER_RIGHT_LABELS[a]}
              </button>
            ))}
          </fieldset>
        </div>
      ))}
    </section>
  );
}

// ---------------------------------------------------------------- passkeys

export const passkeysSupported = () =>
  typeof window !== "undefined" && "PublicKeyCredential" in window && window.isSecureContext;

export function PasskeysCard({ user }: { user: string | undefined }) {
  const qc = useQueryClient();
  const toast = useToast();
  const list = useQuery({ queryKey: ["passkeys"], queryFn: api.passkeys });
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  const supported = passkeysSupported();
  return (
    <section className="card">
      <h2 className="h2">Sign-in</h2>
      <div className="kv">
        <span className="muted">Signed in</span>
        <span>{user}</span>
      </div>
      <span className="label">Passkeys</span>
      {list.data?.length === 0 && (
        <span className="small muted">
          None yet. A passkey signs you in with your device's fingerprint, face or PIN instead of
          the password.
        </span>
      )}
      {list.data?.map((p) => (
        <div key={p.id} className="check-row" style={{ alignItems: "center" }}>
          <span className="stack grow">
            <strong>{p.name}</strong>
            <span className="small muted">
              added {ago(p.createdAt)}
              {p.lastUsedAt ? ` · used ${ago(p.lastUsedAt)}` : ""}
            </span>
          </span>
          <button
            type="button"
            className="btn"
            onClick={async () => {
              if (!confirm(`Remove the passkey ${p.name}?`)) return;
              try {
                await api.removePasskey(p.id);
                await qc.invalidateQueries({ queryKey: ["passkeys"] });
              } catch (e) {
                toast((e as Error).message, true);
              }
            }}
          >
            Remove
          </button>
        </div>
      ))}
      {supported ? (
        <div className="inline" style={{ gap: 8 }}>
          <input
            className="input grow"
            aria-label="Name of the new passkey"
            placeholder="e.g. Phone"
            value={name}
            onChange={(e) => setName(e.target.value)}
          />
          <button
            type="button"
            className="btn"
            disabled={busy}
            onClick={async () => {
              setBusy(true);
              try {
                const options = await api.passkeyOptions();
                const response = await startRegistration({ optionsJSON: options as never });
                await api.addPasskey(name || "Passkey", response);
                setName("");
                await qc.invalidateQueries({ queryKey: ["passkeys"] });
                toast("Passkey added");
              } catch (e) {
                if ((e as Error).name !== "NotAllowedError") toast((e as Error).message, true);
              } finally {
                setBusy(false);
              }
            }}
          >
            Add passkey
          </button>
        </div>
      ) : (
        <span className="small muted">
          Passkeys need HTTPS (or localhost) and a browser that supports them.
        </span>
      )}
    </section>
  );
}

/** "Sign in with a passkey" on the sign-in page. */
export async function signInWithPasskey(): Promise<void> {
  const { id, options } = await api.passkeySignInOptions();
  const response = await startAuthentication({ optionsJSON: options as never });
  await api.passkeySignIn(id, response);
}

// ---------------------------------------------------------------- webhooks

const EMPTY_HOOK: WebhookInput = {
  name: "",
  url: "",
  events: ["question.asked", "task.stalled", "task.done"],
  projects: null,
  enabled: true,
};

export function WebhooksSettings() {
  const qc = useQueryClient();
  const toast = useToast();
  const hooks = useQuery({ queryKey: ["webhooks"], queryFn: api.webhooks });
  const [editing, setEditing] = useState<Webhook | "new" | null>(null);
  const [secret, setSecret] = useState<{ name: string; value: string } | null>(null);
  if (hooks.isPending) return <Spinner />;
  if (hooks.isError) return <ErrorAlert error={hooks.error} />;
  return (
    <div className="stack" style={{ gap: 16 }}>
      <section className="card">
        <div className="head">
          <div className="stack">
            <h2 className="h2">Webhooks</h2>
            <span className="small muted">
              agentbox posts events as JSON, signed with the webhook's secret in{" "}
              <code className="inline">X-Agentbox-Signature</code> (HMAC-SHA256). Failed deliveries
              are tried twice more.
            </span>
          </div>
          <div className="actions">
            <button type="button" className="btn btn-p" onClick={() => setEditing("new")}>
              New webhook
            </button>
          </div>
        </div>
        {secret && (
          <div className="alert alert-info stack" style={{ gap: 8 }}>
            <strong>Signing secret for {secret.name}. Copy it now: it is not shown again.</strong>
            <Copyable label="Secret" value={secret.value} />
          </div>
        )}
        {hooks.data.length === 0 && <p className="muted">No webhooks yet.</p>}
        {hooks.data.map((h) => {
          const last = h.deliveries[0];
          return (
            <div key={h.id} className="check-row" style={{ alignItems: "center" }}>
              <span className="stack grow" style={{ gap: 2, minWidth: 0 }}>
                <strong>
                  {h.name} {!h.enabled && <span className="pill pill-stopped">off</span>}
                </strong>
                <span className="mono small wrap-any">{h.url}</span>
                <span className="small muted">
                  {h.events.length} events · {h.projects ? h.projects.join(", ") : "all projects"}
                  {last && (
                    <>
                      {" · last "}
                      <span style={{ color: last.error ? "var(--bad)" : undefined }}>
                        {last.error ?? `HTTP ${last.status}`}
                      </span>{" "}
                      {ago(last.at)}
                    </>
                  )}
                </span>
              </span>
              <div className="actions">
                <button
                  type="button"
                  className="btn"
                  onClick={async () => {
                    try {
                      const d = await api.testWebhook(h.id);
                      await qc.invalidateQueries({ queryKey: ["webhooks"] });
                      toast(
                        d.error ? `Failed: ${d.error}` : `Delivered (HTTP ${d.status})`,
                        !!d.error,
                      );
                    } catch (e) {
                      toast((e as Error).message, true);
                    }
                  }}
                >
                  Test
                </button>
                <button type="button" className="btn" onClick={() => setEditing(h)}>
                  Edit
                </button>
              </div>
            </div>
          );
        })}
      </section>
      {editing && (
        <WebhookSheet
          hook={editing === "new" ? null : editing}
          onClose={() => setEditing(null)}
          onSecret={(name, value) => setSecret({ name, value })}
        />
      )}
    </div>
  );
}

function WebhookSheet({
  hook,
  onClose,
  onSecret,
}: {
  hook: Webhook | null;
  onClose: () => void;
  onSecret: (name: string, secret: string) => void;
}) {
  const qc = useQueryClient();
  const [w, setW] = useState<WebhookInput>(
    hook
      ? {
          name: hook.name,
          url: hook.url,
          events: hook.events,
          projects: hook.projects,
          enabled: hook.enabled,
        }
      : EMPTY_HOOK,
  );
  const [error, setError] = useState<unknown>(null);
  const done = async () => {
    await qc.invalidateQueries({ queryKey: ["webhooks"] });
    onClose();
  };
  const toggle = (e: WebhookEvent, on: boolean) =>
    setW({ ...w, events: on ? [...w.events, e] : w.events.filter((x) => x !== e) });
  return (
    <Sheet
      title={hook ? hook.name : "New webhook"}
      onClose={onClose}
      footer={
        <>
          {hook && (
            <button
              type="button"
              className="btn"
              onClick={async () => {
                if (!confirm(`Remove the webhook ${hook.name}?`)) return;
                try {
                  await api.deleteWebhook(hook.id);
                  await done();
                } catch (e) {
                  setError(e);
                }
              }}
            >
              Remove
            </button>
          )}
          <button
            type="button"
            className="btn btn-p"
            disabled={
              !w.name.trim() || !w.url.trim() || !w.events.length || w.projects?.length === 0
            }
            onClick={async () => {
              setError(null);
              try {
                if (hook) {
                  await api.updateWebhook(hook.id, w);
                } else {
                  const r = await api.createWebhook(w);
                  onSecret(r.webhook.name, r.secret);
                }
                await done();
              } catch (e) {
                setError(e);
              }
            }}
          >
            {hook ? "Save" : "Add webhook"}
          </button>
        </>
      }
    >
      <div className="stack" style={{ gap: 18 }}>
        <Field label="Name">
          {(id) => (
            <input
              id={id}
              className="input"
              value={w.name}
              placeholder="assistant"
              onChange={(e) => setW({ ...w, name: e.target.value })}
            />
          )}
        </Field>
        <Field label="URL">
          {(id) => (
            <input
              id={id}
              className="input mono"
              value={w.url}
              placeholder="https://hooks.example/agentbox"
              onChange={(e) => setW({ ...w, url: e.target.value })}
            />
          )}
        </Field>
        <div className="check-row">
          <strong className="grow">On</strong>
          <Switch label="On" checked={w.enabled} onChange={(enabled) => setW({ ...w, enabled })} />
        </div>
        <div className="stack" style={{ gap: 0 }}>
          <span className="label">Events</span>
          {WEBHOOK_EVENTS.map((e) => (
            <div key={e} className="check-row">
              <span className="stack">
                <strong>{WEBHOOK_EVENT_LABELS[e]}</strong>
                <span className="mono small muted">{e}</span>
              </span>
              <Switch
                label={WEBHOOK_EVENT_LABELS[e]}
                checked={w.events.includes(e)}
                onChange={(on) => toggle(e, on)}
              />
            </div>
          ))}
        </div>
        <div className="stack" style={{ gap: 6 }}>
          <span className="label">Projects</span>
          <ProjectsPicker value={w.projects} onChange={(projects) => setW({ ...w, projects })} />
        </div>
        {hook && (
          <div className="stack" style={{ gap: 6 }}>
            <span className="label">Signing secret</span>
            <button
              type="button"
              className="btn"
              onClick={async () => {
                if (!confirm("Make a new secret? The old one stops working at once.")) return;
                try {
                  const r = await api.renewWebhookSecret(hook.id);
                  onSecret(hook.name, r.secret);
                  onClose();
                } catch (e) {
                  setError(e);
                }
              }}
            >
              New secret
            </button>
          </div>
        )}
        {hook && hook.deliveries.length > 0 && (
          <div className="stack" style={{ gap: 4 }}>
            <span className="label">Last deliveries</span>
            {hook.deliveries.map((d) => (
              <span key={`${d.at}-${d.event}`} className="small">
                <span className="mono">{d.event}</span>{" "}
                <span style={{ color: d.error ? "var(--bad)" : "var(--ok)" }}>
                  {d.error ?? `HTTP ${d.status}`}
                </span>{" "}
                <span className="muted">
                  {d.ms} ms · {ago(d.at)}
                </span>
              </span>
            ))}
          </div>
        )}
        <ErrorAlert error={error} />
      </div>
    </Sheet>
  );
}

// ---------------------------------------------------------------- API and MCP

export function ApiSettings() {
  const meta = useQuery({ queryKey: ["meta"], queryFn: api.meta });
  const base = meta.data?.publicUrl ?? location.origin;
  const mcp = `${base}/api/v1/mcp`;
  return (
    <div className="grid2">
      <section className="card">
        <h2 className="h2">REST API</h2>
        <span className="small muted">
          Everything the web UI does goes through this API. Send an API token as a bearer token.
        </span>
        <div className="kv">
          <span className="muted">Version</span>
          <span className="mono">
            {meta.data?.version}
            {meta.data?.codename ? ` “${meta.data.codename}”` : ""}
          </span>
          <span className="muted">Base URL</span>
          <span className="mono small wrap-any">{base}/api/v1</span>
          <span className="muted">OpenAPI</span>
          <a href="/openapi.json" className="mono small">
            /openapi.json
          </a>
        </div>
        <pre className="pre">{`curl -H "Authorization: Bearer $AGENTBOX_TOKEN" \\
  ${base}/api/v1/projects`}</pre>
      </section>
      <section className="card">
        <h2 className="h2">MCP server</h2>
        <span className="small muted">
          For external agents and assistants (Streamable HTTP). Its tools list projects, start and
          stop boxes, follow sessions, send messages, answer questions and run tasks, each within
          the token's rights.
        </span>
        <Copyable label="URL" value={mcp} />
        <span className="label">Claude Code</span>
        <pre className="pre">{`claude mcp add --transport http agentbox \\
  ${mcp} \\
  --header "Authorization: Bearer $AGENTBOX_TOKEN"`}</pre>
        <span className="label">Other agents (JSON)</span>
        <pre className="pre">
          {JSON.stringify(
            {
              mcpServers: {
                agentbox: {
                  type: "http",
                  url: mcp,
                  headers: { Authorization: "Bearer <token>" },
                },
              },
            },
            null,
            2,
          )}
        </pre>
      </section>
    </div>
  );
}
