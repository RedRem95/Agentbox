import type { RustDeskAddressBook } from "@agentbox/shared";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { api } from "../api.ts";
import { ago, ErrorAlert, Field, Spinner, Switch, useToast } from "../components.tsx";

type Account = { username: string; password?: string; passwordSet?: boolean };

/** Settings › General: the RustDesk address book agentbox keeps in sync. */
export function RustDeskAddressBookCard() {
  const qc = useQueryClient();
  const toast = useToast();
  const info = useQuery({ queryKey: ["rustdesk-ab"], queryFn: api.rustdeskAddressBook });
  const rd = useQuery({ queryKey: ["rustdesk"], queryFn: api.rustdeskSettings });
  const [draft, setDraft] = useState<
    (Omit<RustDeskAddressBook, "accounts"> & { accounts: Account[] }) | null
  >(null);
  const [tag, setTag] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const d = info.data;
  if (!d) return info.error ? <ErrorAlert error={info.error} /> : null;
  const v: Omit<RustDeskAddressBook, "accounts"> & { accounts: Account[] } = draft ?? {
    ...d,
    accounts: d.accounts as Account[],
  };
  const set = (patch: Partial<typeof v>) => setDraft({ ...v, ...patch });
  const noApi = !rd.data?.apiServer;
  const lan = rd.data?.mode === "lan";
  return (
    <section className="card">
      <div className="check-row">
        <span className="stack">
          <strong>Address book</strong>
          <span className="small muted">
            An entry per box with RustDesk in the address book of your API server, named after the
            project. agentbox only changes the entries it made.
          </span>
        </span>
        <Switch label="Address book" checked={v.enabled} onChange={(enabled) => set({ enabled })} />
      </div>
      {v.enabled && noApi && (
        <span className="small" style={{ color: "var(--warn-ink)" }}>
          Set the API server above first (lejianwen/rustdesk-api, Server Pro, or another server with
          RustDesk's client API).
        </span>
      )}
      {v.enabled && (
        <>
          <span className="label">Where</span>
          <fieldset className="tabs">
            <legend className="sr-only">Where</legend>
            {(
              [
                ["personal", "Personal address book"],
                ["shared", "Shared address book"],
              ] as const
            ).map(([t, label]) => (
              <button
                key={t}
                type="button"
                className="tab"
                aria-pressed={v.target === t}
                onClick={() => set({ target: t })}
              >
                {label}
              </button>
            ))}
          </fieldset>
          <span className="small muted">
            {v.target === "personal"
              ? "Each account below gets every box in its own address book: one account for one person, several for several. agentbox needs each account's own password."
              : "Recommended: an account of its own for agentbox owns the shared address book, shared read-only with the people who should see the boxes. agentbox only needs that account's password."}
          </span>
          {v.target === "shared" && (
            <Field label="Shared address book">
              {(id) => (
                <input
                  id={id}
                  className="input"
                  value={v.sharedName}
                  onChange={(e) => set({ sharedName: e.target.value })}
                />
              )}
            </Field>
          )}
          <span className="label">Accounts</span>
          {v.accounts.map((a, i) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: rows have no ID; the user name is edited in place
            <div key={i} className="inline" style={{ flexWrap: "wrap" }}>
              <input
                className="input mono"
                style={{ flex: "1 1 120px" }}
                aria-label="User"
                placeholder="user"
                value={a.username}
                onChange={(e) =>
                  set({
                    accounts: v.accounts.map((x, j) =>
                      j === i ? { ...x, username: e.target.value } : x,
                    ),
                  })
                }
              />
              <input
                className="input"
                style={{ flex: "1 1 140px" }}
                type="password"
                aria-label={`Password of ${a.username || "the account"}`}
                placeholder={a.passwordSet ? "stored – type to change" : "password"}
                value={a.password ?? ""}
                onChange={(e) =>
                  set({
                    accounts: v.accounts.map((x, j) =>
                      j === i ? { ...x, password: e.target.value || undefined } : x,
                    ),
                  })
                }
              />
              <button
                type="button"
                className="btn"
                onClick={() => set({ accounts: v.accounts.filter((_, j) => j !== i) })}
              >
                Remove
              </button>
            </div>
          ))}
          <div className="actions" style={{ justifyContent: "flex-start" }}>
            <button
              type="button"
              className="btn"
              onClick={() => set({ accounts: [...v.accounts, { username: "" }] })}
            >
              Add account
            </button>
          </div>
          <span className="small muted">
            Accounts that exist on the API server, without a second factor: agentbox signs in like
            the RustDesk app. Their passwords are stored encrypted and never shown again.
          </span>
          <Field
            label="Entry name"
            hint="{name} project name, {project} its ID, {server} this machine, {id} the RustDesk ID"
          >
            {(id) => (
              <input
                id={id}
                className="input mono"
                value={v.alias}
                onChange={(e) => set({ alias: e.target.value })}
              />
            )}
          </Field>
          <span className="label">Tags</span>
          <div className="chips">
            {v.tags.map((t) => (
              <button
                key={t}
                type="button"
                className="chip"
                title="Remove"
                onClick={() => set({ tags: v.tags.filter((x) => x !== t) })}
              >
                {t} ×
              </button>
            ))}
            <input
              className="input mono"
              style={{ width: 140 }}
              aria-label="Add a tag"
              placeholder="add a tag"
              value={tag}
              onChange={(e) => setTag(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && tag.trim()) {
                  e.preventDefault();
                  set({ tags: [...new Set([...v.tags, tag.trim()])] });
                  setTag("");
                }
              }}
            />
          </div>
          <div className="check-row">
            <span className="stack">
              <strong>Password in the entry</strong>
              <span className="small muted">
                The box's RustDesk password goes into the entry, so a client connects without typing
                it.
              </span>
            </span>
            <Switch
              label="Password in the entry"
              checked={v.password}
              onChange={(password) => set({ password })}
            />
          </div>
          {lan && (
            <Field
              label="Host for LAN entries"
              hint="How clients reach this machine, e.g. a LAN or Tailscale name; empty: its host name."
            >
              {(id) => (
                <input
                  id={id}
                  className="input mono"
                  value={v.lanHost}
                  onChange={(e) => set({ lanHost: e.target.value })}
                />
              )}
            </Field>
          )}
          {d.status.map((s) => (
            <span
              key={s.username}
              className="small"
              style={{ color: s.error ? "var(--bad)" : undefined }}
            >
              <span className="mono">{s.username}</span>:{" "}
              {s.error ?? (s.at ? `${s.entries} entries, synced ${ago(s.at)}` : "not synced yet")}
            </span>
          ))}
        </>
      )}
      <ErrorAlert error={error} />
      <div className="actions">
        {d.enabled && (
          <button
            type="button"
            className="btn"
            disabled={busy}
            onClick={async () => {
              setBusy(true);
              try {
                qc.setQueryData(["rustdesk-ab"], await api.syncRustdeskAddressBook());
              } catch (e) {
                toast((e as Error).message, true);
              } finally {
                setBusy(false);
              }
            }}
          >
            {busy && <Spinner />} Sync now
          </button>
        )}
        <button
          type="button"
          className="btn btn-p"
          disabled={!draft}
          onClick={async () => {
            setError(null);
            try {
              const {
                status: _s,
                off: _o,
                ...rest
              } = v as typeof v & { status?: unknown; off?: unknown };
              qc.setQueryData(
                ["rustdesk-ab"],
                await api.setRustdeskAddressBook({
                  ...rest,
                  accounts: v.accounts.map((a) => ({
                    username: a.username.trim(),
                    ...(a.password ? { password: a.password } : {}),
                  })),
                }),
              );
              setDraft(null);
              toast("Saved");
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

/** Project › Desktop card: keep this box out of the address book. */
export function ProjectAddressBookSwitch({ project }: { project: string }) {
  const qc = useQueryClient();
  const toast = useToast();
  const info = useQuery({ queryKey: ["rustdesk-ab"], queryFn: api.rustdeskAddressBook });
  if (!info.data?.enabled) return null;
  const off = info.data.off.includes(project);
  return (
    <div className="check-row">
      <span className="stack">
        <strong>In the RustDesk address book</strong>
        <span className="small muted">Settings › General decides where.</span>
      </span>
      <Switch
        label="In the RustDesk address book"
        checked={!off}
        onChange={async (on) => {
          try {
            await api.setProjectAddressBook(project, !on);
            await qc.invalidateQueries({ queryKey: ["rustdesk-ab"] });
          } catch (e) {
            toast((e as Error).message, true);
          }
        }}
      />
    </div>
  );
}
