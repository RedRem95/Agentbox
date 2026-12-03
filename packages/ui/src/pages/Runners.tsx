import type { Runner, RunnerJoinToken, Snapshot } from "@agentbox/shared";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { api } from "../api.ts";
import { ago, ErrorAlert, Field, Icon, Sheet, Spinner, Switch, useToast } from "../components.tsx";
import { useBox } from "./Box.tsx";

const gb = (bytes: number) =>
  bytes >= 1024 ** 3
    ? `${Math.round((bytes / 1024 ** 3) * 10) / 10} GB`
    : `${Math.max(1, Math.round(bytes / 1024 ** 2))} MB`;

const REASON: Record<Snapshot["reason"], string> = {
  stop: "on stop",
  manual: "by hand",
  move: "before a move",
};

/** Settings › Runners: the machines boxes run on, adding one, snapshots. */
export function RunnersSettings() {
  const runners = useQuery({ queryKey: ["runners"], queryFn: api.runners, refetchInterval: 5000 });
  const [adding, setAdding] = useState(false);
  return (
    <div className="grid2">
      <section className="card" aria-label="Runners">
        <div className="head">
          <h2 className="h2">Runners</h2>
          <button type="button" className="btn" onClick={() => setAdding(true)}>
            Add a runner
          </button>
        </div>
        <span className="small muted">
          Machines that run boxes and helpers. A runner on another machine connects out to this
          server, so it needs no open port; its boxes reach the server through it.
        </span>
        <ErrorAlert error={runners.error} />
        {runners.isPending && <Spinner />}
        {runners.data?.length === 0 && (
          <span className="small muted">
            No runner yet: this server has no Docker of its own. Add one to start boxes.
          </span>
        )}
        {runners.data?.map((r) => (
          <RunnerRow key={r.id} r={r} />
        ))}
      </section>
      <div className="col">
        <SnapshotSettingsCard />
        <section className="card">
          <h2 className="h2">Where boxes go</h2>
          <ul className="small" style={{ margin: 0, paddingLeft: 18, display: "grid", gap: 6 }}>
            <li>
              A project stays on the runner its data is on. The first start picks the built-in
              runner while it has room, otherwise the one with the most free memory.
            </li>
            <li>
              Projects with an emulator need KVM, GPU helpers a GPU; runners without them are
              skipped. A project can be pinned to a runner (Project › General).
            </li>
            <li>
              Moving a project stops it, takes a snapshot, restores it on the other runner and
              starts it there. Toolchains and caches are installed again.
            </li>
          </ul>
        </section>
      </div>
      {adding && <AddRunnerSheet onClose={() => setAdding(false)} />}
    </div>
  );
}

function RunnerRow({ r }: { r: Runner }) {
  const qc = useQueryClient();
  const toast = useToast();
  const patch = useMutation({
    mutationFn: (draining: boolean) => api.patchRunner(r.id, { draining }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["runners"] }),
    onError: (e) => toast(e.message, true),
  });
  const facts = [
    r.hostName,
    r.cpus !== null ? `${r.cpus} cores` : null,
    r.memoryGb !== null ? `${r.memoryGb} GB` : null,
    r.dockerVersion ? `Docker ${r.dockerVersion}` : null,
  ].filter(Boolean);
  async function remove() {
    const force =
      r.projects.length > 0 &&
      confirm(
        `${r.name} has the data of ${r.projects.join(", ")}. Remove it anyway? These projects start from their last snapshot next time; what changed after it is lost.`,
      );
    if (r.projects.length > 0 && !force) return;
    if (!force && !confirm(`Remove ${r.name}? It has to join again to come back.`)) return;
    try {
      await api.removeRunner(r.id, force);
      await qc.invalidateQueries({ queryKey: ["runners"] });
      toast(`${r.name} removed`);
    } catch (e) {
      toast((e as Error).message, true);
    }
  }
  return (
    <div className="stack" style={{ gap: 8, paddingTop: 12, borderTop: "1px solid var(--border)" }}>
      <div className="check-row">
        <span className="stack" style={{ gap: 4, minWidth: 0 }}>
          <span className="inline" style={{ gap: 8, flexWrap: "wrap" }}>
            <span className={`dot ${r.online ? (r.error ? "dot-warn" : "dot-ok") : "dot-bad"}`} />
            <strong>{r.name}</strong>
            {r.local && <span className="chip">built-in</span>}
            {r.kvm && <span className="chip">KVM</span>}
            {r.gpu && <span className="chip">GPU</span>}
            {r.draining && <span className="chip chip-hot">no new boxes</span>}
          </span>
          <span className="small muted wrap-any">
            {r.online
              ? facts.join(" · ")
              : `Offline${r.lastSeenAt ? `, last seen ${ago(r.lastSeenAt)}` : ", never connected"}`}
          </span>
          <span className="small muted">
            {r.projects.length
              ? `${r.projects.length} ${r.projects.length === 1 ? "project" : "projects"}: ${r.projects.join(", ")}`
              : "No projects"}
            {r.memoryAllocatedGb ? ` · ${r.memoryAllocatedGb} GB in use` : ""}
          </span>
          {r.online && r.error && (
            <span className="small" style={{ color: "var(--warn-ink)" }}>
              {r.error}
            </span>
          )}
        </span>
        <Switch
          label={`${r.name} takes new boxes`}
          checked={!r.draining}
          onChange={(on) => patch.mutate(!on)}
        />
      </div>
      {!r.local && (
        <div className="actions" style={{ justifyContent: "flex-start" }}>
          <button type="button" className="btn" onClick={() => void remove()}>
            Remove
          </button>
        </div>
      )}
    </div>
  );
}

function AddRunnerSheet({ onClose }: { onClose: () => void }) {
  const qc = useQueryClient();
  const toast = useToast();
  const [name, setName] = useState("");
  const [made, setMade] = useState<RunnerJoinToken | null>(null);
  const create = useMutation({
    mutationFn: () => api.addRunner(name.trim()),
    onSuccess: (t) => {
      setMade(t);
      void qc.invalidateQueries({ queryKey: ["runners"] });
    },
  });
  return (
    <Sheet
      title="Add a runner"
      onClose={onClose}
      footer={
        made ? (
          <button type="button" className="btn btn-p" onClick={onClose}>
            Done
          </button>
        ) : (
          <button
            type="button"
            className="btn btn-p"
            disabled={!name.trim() || create.isPending}
            onClick={() => create.mutate()}
          >
            Create join token
          </button>
        )
      }
    >
      {!made ? (
        <>
          <Field label="Name" hint="The machine, e.g. NAS or Laptop">
            {(id) => (
              <input
                id={id}
                className="input"
                value={name}
                maxLength={60}
                onChange={(e) => setName(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && name.trim()) create.mutate();
                }}
              />
            )}
          </Field>
          <span className="small muted">
            The machine needs Docker and a way to reach this server. The token works once, within an
            hour; after that the runner signs in with its own key.
          </span>
          <ErrorAlert error={create.error} />
        </>
      ) : (
        <>
          <span className="small">
            On {made.name}, put this into a <span className="mono">compose.yaml</span> and run{" "}
            <span className="mono">docker compose up -d</span>. It shows up here once it connects.
          </span>
          <pre className="pre" style={{ maxHeight: 360 }}>
            {made.compose}
          </pre>
          <div className="actions" style={{ justifyContent: "flex-start" }}>
            <button
              type="button"
              className="btn"
              onClick={() =>
                void navigator.clipboard
                  .writeText(made.compose)
                  .then(() => toast("Copied"))
                  .catch(() => toast("Copying didn't work", true))
              }
            >
              <Icon name="copy" size={16} /> Copy
            </button>
          </div>
          <span className="small muted">
            The token expires {new Date(made.expiresAt).toLocaleTimeString()}. Runners reach the
            server at <span className="mono">{made.serverUrl}</span>; set AGENTBOX_PUBLIC_URL if
            that isn't the right address.
          </span>
        </>
      )}
    </Sheet>
  );
}

function SnapshotSettingsCard() {
  const qc = useQueryClient();
  const toast = useToast();
  const q = useQuery({ queryKey: ["snapshot-settings"], queryFn: api.snapshotSettings });
  const [keep, setKeep] = useState<string | null>(null);
  const save = useMutation({
    mutationFn: (v: { onStop: boolean; keep: number }) => api.setSnapshotSettings(v),
    onSuccess: (v) => {
      qc.setQueryData(["snapshot-settings"], v);
      setKeep(null);
      toast("Saved");
    },
    onError: (e) => toast(e.message, true),
  });
  const d = q.data;
  if (!d) return q.error ? <ErrorAlert error={q.error} /> : null;
  return (
    <section className="card">
      <h2 className="h2">Snapshots</h2>
      <span className="small muted">
        A copy of a box's home (agent sessions and logins), its /src (work not pushed yet) and the
        data of helpers that move with it, kept by this server with restic: incremental and
        encrypted. Snapshots let a project move to another runner, even when its machine is off.
      </span>
      <div className="check-row">
        <span className="stack">
          <strong>On every stop</strong>
          <span className="small muted">Takes a moment after the box stopped.</span>
        </span>
        <Switch
          label="Snapshot on every stop"
          checked={d.onStop}
          onChange={(onStop) => save.mutate({ ...d, onStop })}
        />
      </div>
      <Field label="Kept per project">
        {(id) => (
          <input
            id={id}
            className="input"
            type="number"
            min={1}
            max={100}
            value={keep ?? String(d.keep)}
            onChange={(e) => setKeep(e.target.value)}
          />
        )}
      </Field>
      <div className="actions">
        <button
          type="button"
          className="btn btn-p"
          disabled={keep === null || !(Number(keep) >= 1)}
          onClick={() => save.mutate({ ...d, keep: Number(keep) })}
        >
          Save
        </button>
      </div>
    </section>
  );
}

const PHASE: Record<string, string> = {
  stopping: "Stopping the box",
  snapshot: "Taking a snapshot",
  restoring: "Restoring it there",
  starting: "Starting it there",
  failed: "The move failed",
};

/** Project › General: where the project runs, moving it, its snapshots. */
export function ProjectRunnerCard({ project }: { project: string }) {
  const qc = useQueryClient();
  const toast = useToast();
  const box = useBox(project);
  const pl = useQuery({
    queryKey: ["placement", project],
    queryFn: () => api.placement(project),
    refetchInterval: (q) => (q.state.data?.move || q.state.data?.busy ? 2000 : 15_000),
  });
  const snaps = useQuery({
    queryKey: ["snapshots", project],
    queryFn: () => api.snapshots(project),
    refetchInterval: pl.data?.busy || pl.data?.move ? 3000 : false,
  });
  const [to, setTo] = useState("");
  const [fromSnapshot, setFromSnapshot] = useState(false);
  const refresh = () => {
    void qc.invalidateQueries({ queryKey: ["placement", project] });
    void qc.invalidateQueries({ queryKey: ["snapshots", project] });
    void qc.invalidateQueries({ queryKey: ["box", project] });
  };
  const act = useMutation({
    mutationFn: (fn: () => Promise<unknown>) => fn(),
    onSuccess: refresh,
    onError: (e) => toast(e.message, true),
  });
  const p = pl.data;
  if (!p) return pl.error ? <ErrorAlert error={pl.error} /> : null;
  const name = (id: string | null) => p.runners.find((r) => r.id === id)?.name ?? id ?? "";
  const here = p.runners.find((r) => r.id === p.location);
  const targets = p.runners.filter((r) => r.id !== p.location);
  const target = targets.find((r) => r.id === to);
  const stopped = box.data?.state === "stopped";
  const several = p.runners.length > 1;
  return (
    <section className="card" aria-label="Runner and snapshots">
      <h2 className="h2">{several ? "Runner and snapshots" : "Snapshots"}</h2>
      {several && (
        <>
          <span className="small">
            {p.location ? (
              <>
                Data and box on <strong>{name(p.location)}</strong>
                {here && !here.online ? " (offline)" : ""}
              </>
            ) : (
              "Not on a runner yet: the first start picks one."
            )}
            {p.needs.length ? ` · needs ${p.needs.join(" and ").toUpperCase()}` : ""}
          </span>
          <Field label="Pinned to" hint="Where the first start goes; moves keep the pin.">
            {(id) => (
              <select
                id={id}
                className="input"
                value={p.runner ?? ""}
                onChange={(e) =>
                  act.mutate(() => api.setPlacement(project, { runner: e.target.value || null }))
                }
              >
                <option value="">Any runner (agentbox picks)</option>
                {p.runners.map((r) => (
                  <option key={r.id} value={r.id}>
                    {r.name}
                    {r.unfit ? ` (${r.unfit})` : ""}
                  </option>
                ))}
              </select>
            )}
          </Field>
          {p.location && targets.length > 0 && (
            <div className="stack" style={{ gap: 8 }}>
              <span className="label">Move to</span>
              <div className="inline" style={{ flexWrap: "wrap", gap: 8 }}>
                <select
                  aria-label="Move to"
                  className="input"
                  style={{ flex: "1 1 160px" }}
                  value={to}
                  onChange={(e) => setTo(e.target.value)}
                >
                  <option value="">Choose a runner</option>
                  {targets.map((r) => (
                    <option key={r.id} value={r.id} disabled={Boolean(r.unfit)}>
                      {r.name}
                      {r.unfit ? ` (${r.unfit})` : ""}
                    </option>
                  ))}
                </select>
                <button
                  type="button"
                  className="btn"
                  disabled={!target || Boolean(target.unfit) || Boolean(p.move) || !p.snapshots}
                  onClick={() => {
                    if (!target) return;
                    if (
                      !confirm(
                        `Move ${project} to ${target.name}? The box stops, moves with its data and starts there again if it ran.`,
                      )
                    )
                      return;
                    act.mutate(() => api.moveProject(project, target.id, fromSnapshot));
                  }}
                >
                  Move
                </button>
              </div>
              {here && !here.online && (
                <label className="inline small" style={{ gap: 8 }}>
                  <input
                    type="checkbox"
                    checked={fromSnapshot}
                    onChange={(e) => setFromSnapshot(e.target.checked)}
                  />
                  {name(p.location)} is offline: move from the last snapshot (changes after it are
                  lost)
                </label>
              )}
            </div>
          )}
          {p.move && (
            <span
              className="small"
              style={{ color: p.move.phase === "failed" ? "var(--bad)" : undefined }}
            >
              {p.move.phase !== "failed" && <Spinner />} Moving to {name(p.move.to)}:{" "}
              {PHASE[p.move.phase]}
              {p.move.error ? `. ${p.move.error}` : ""}
            </span>
          )}
        </>
      )}
      <div className="check-row">
        <span className="stack">
          <strong>Snapshots</strong>
          <span className="small muted">
            {p.snapshots
              ? "Taken when the box stops (Settings › Runners)."
              : "Off: the data stays on its machine only and can't move."}
          </span>
        </span>
        <Switch
          label="Snapshots"
          checked={p.snapshots}
          onChange={(on) => act.mutate(() => api.setPlacement(project, { snapshots: on }))}
        />
      </div>
      {p.busy && (
        <span className="small">
          <Spinner /> {p.busy}
        </span>
      )}
      {snaps.data?.map((s) => (
        <div key={s.id} className="check-row">
          <span className="stack" style={{ gap: 2 }}>
            <span>
              {new Date(s.at).toLocaleString()}{" "}
              <span className="muted small">{REASON[s.reason]}</span>
            </span>
            <span className="small muted">
              {gb(s.bytes)}, {gb(s.addedBytes)} new · from {s.runner} · {ago(s.at)}
            </span>
          </span>
          <button
            type="button"
            className="btn"
            disabled={!stopped || Boolean(p.busy)}
            title={stopped ? undefined : "Stop the box first"}
            onClick={() => {
              if (
                !confirm(
                  `Restore the snapshot from ${new Date(s.at).toLocaleString()}? The box's home, /src and helper data are replaced with it.`,
                )
              )
                return;
              act.mutate(() => api.restoreSnapshot(project, s.id));
            }}
          >
            Restore
          </button>
        </div>
      ))}
      {snaps.data?.length === 0 && p.snapshots && (
        <span className="small muted">No snapshot yet.</span>
      )}
      {p.snapshots && (
        <div className="actions">
          <button
            type="button"
            className="btn"
            disabled={!stopped || !p.location || Boolean(p.busy)}
            title={stopped ? undefined : "Stop the box first"}
            onClick={() => act.mutate(() => api.takeSnapshot(project))}
          >
            Snapshot now
          </button>
        </div>
      )}
    </section>
  );
}
