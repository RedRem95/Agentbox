import type { Project, Template } from "@agentbox/shared";
import { toolchainLabel } from "@agentbox/shared";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useState } from "react";
import { api } from "../api.ts";
import { ErrorAlert, Field, Spinner, useToast } from "../components.tsx";
import { agentName } from "./Sessions.tsx";

/**
 * Project templates: picking one for a new project, saving a project as one, and managing them
 * (Settings › Templates).
 */

export function TemplateSummaryChips({ t }: { t: Template }) {
  const s = t.summary;
  const chips = [
    ...s.toolchains.map(toolchainLabel),
    ...s.helpers,
    ...s.agents.map((a) => agentName(a as never)),
    ...(s.browser ? ["browser"] : []),
    ...(s.desktop ? ["desktop"] : []),
  ];
  if (!chips.length) return null;
  return (
    <span className="chips">
      {chips.map((c) => (
        <span key={c} className="chip">
          {c}
        </span>
      ))}
    </span>
  );
}

/** New project › From a template: the templates to start from. */
export function TemplatePicker({
  reading,
  error,
  onPick,
}: {
  reading: boolean;
  error: unknown;
  onPick: (id: string) => void;
}) {
  const list = useQuery({ queryKey: ["templates"], queryFn: api.templates });
  const shown = (list.data ?? []).filter((t) => !t.hidden);
  return (
    <div className="stack" style={{ gap: 10 }}>
      <span className="small muted">
        A template sets up toolchains, helpers, agents and instructions. You add the repositories
        next; they start with the template's toolchains.
      </span>
      <ErrorAlert error={list.error ?? error} />
      {list.isPending && <Spinner />}
      <div className="opts">
        {shown.map((t) => (
          <button
            key={t.id}
            type="button"
            className="opt"
            disabled={reading}
            onClick={() => onPick(t.id)}
          >
            <span className="stack grow" style={{ gap: 4 }}>
              <span className="opt-title">
                {t.name} {t.builtin && <span className="chip">starter</span>}
              </span>
              {t.description && <span className="small muted">{t.description}</span>}
              <TemplateSummaryChips t={t} />
            </span>
          </button>
        ))}
      </div>
      {list.data && shown.length === 0 && (
        <p className="muted">No templates. Save a project as one in its General tab.</p>
      )}
    </div>
  );
}

/** Project › General: save this project's configuration as a template. */
export function SaveTemplateCard({ p }: { p: Project }) {
  const qc = useQueryClient();
  const toast = useToast();
  const [name, setName] = useState(p.name);
  const [description, setDescription] = useState(p.description);
  const [busy, setBusy] = useState(false);
  const [saved, setSaved] = useState(false);
  return (
    <section className="card">
      <h2 className="h2">Save as template</h2>
      <span className="small muted">
        Keeps the configuration for new projects: box size, toolchains of the repositories, helpers,
        agents, instructions, files, secrets (names only), desktop and VS Code. No repositories, no
        data.
      </span>
      <form
        className="stack"
        style={{ gap: 12 }}
        onSubmit={async (e) => {
          e.preventDefault();
          setBusy(true);
          try {
            await api.createTemplate({ name: name.trim(), description, project: p.id });
            await qc.invalidateQueries({ queryKey: ["templates"] });
            setSaved(true);
            toast(`Template ${name.trim()} saved`);
          } catch (err) {
            toast((err as Error).message, true);
          } finally {
            setBusy(false);
          }
        }}
      >
        <Field label="Template name">
          {(id) => (
            <input
              id={id}
              className="input"
              value={name}
              onChange={(e) => setName(e.target.value)}
            />
          )}
        </Field>
        <Field label="Description">
          {(id) => (
            <input
              id={id}
              className="input"
              value={description}
              onChange={(e) => setDescription(e.target.value)}
            />
          )}
        </Field>
        <div className="actions">
          {saved && (
            <Link to="/settings" search={{ tab: "templates" }} className="link">
              All templates
            </Link>
          )}
          <button type="submit" className="btn" disabled={busy || !name.trim()}>
            Save as template
          </button>
        </div>
      </form>
    </section>
  );
}

/** Settings › Templates. */
export function TemplatesSettings() {
  const qc = useQueryClient();
  const toast = useToast();
  const list = useQuery({ queryKey: ["templates"], queryFn: api.templates });
  const [name, setName] = useState("");
  const [yaml, setYaml] = useState("");
  const [busy, setBusy] = useState(false);
  const refresh = () => qc.invalidateQueries({ queryKey: ["templates"] });
  const act = async (fn: () => Promise<unknown>, done: string) => {
    try {
      await fn();
      await refresh();
      toast(done);
    } catch (e) {
      toast((e as Error).message, true);
    }
  };
  return (
    <div className="grid2">
      <section className="card">
        <h2 className="h2">Templates</h2>
        <span className="small muted">
          New projects can start from these (Projects › New › From a template). Save your own from a
          project's General tab, or import one below. Built-in starters can be hidden.
        </span>
        <ErrorAlert error={list.error} />
        {list.isPending && <Spinner />}
        {list.data?.map((t) => (
          <div key={t.id} className="check-row template-row">
            <span className="stack grow" style={{ gap: 4, minWidth: 0 }}>
              <strong>
                {t.name} {t.builtin && <span className="chip">starter</span>}
                {t.hidden && <span className="chip">hidden</span>}
              </strong>
              {t.description && <span className="small muted">{t.description}</span>}
              <TemplateSummaryChips t={t} />
              {t.createdBy && <span className="small muted">Saved by {t.createdBy.name}</span>}
            </span>
            <span className="inline" style={{ gap: 12, flex: "none" }}>
              <a className="link" href={api.templateExportUrl(t.id)} download>
                Export
              </a>
              {t.builtin ? (
                <button
                  type="button"
                  className="link"
                  onClick={() =>
                    void act(
                      () => api.updateTemplate(t.id, { hidden: !t.hidden }),
                      t.hidden ? `${t.name} shown` : `${t.name} hidden`,
                    )
                  }
                >
                  {t.hidden ? "Show" : "Hide"}
                </button>
              ) : (
                <button
                  type="button"
                  className="link link-bad"
                  onClick={() => {
                    if (confirm(`Delete the template ${t.name}? Projects made from it stay.`)) {
                      void act(() => api.deleteTemplate(t.id), `${t.name} deleted`);
                    }
                  }}
                >
                  Delete
                </button>
              )}
            </span>
          </div>
        ))}
      </section>
      <section className="card">
        <h2 className="h2">Import a template</h2>
        <span className="small muted">
          Project YAML: an exported template or project, or an .agentbox.yaml. Repositories in it
          are left out.
        </span>
        <form
          className="stack"
          style={{ gap: 12 }}
          onSubmit={async (e) => {
            e.preventDefault();
            setBusy(true);
            await act(async () => {
              await api.createTemplate({ name: name.trim(), yaml });
              setName("");
              setYaml("");
            }, "Template imported");
            setBusy(false);
          }}
        >
          <Field label="Name">
            {(id) => (
              <input
                id={id}
                className="input"
                value={name}
                onChange={(e) => setName(e.target.value)}
              />
            )}
          </Field>
          <Field label="YAML">
            {(id) => (
              <textarea
                id={id}
                className="area"
                value={yaml}
                onChange={(e) => setYaml(e.target.value)}
                style={{ minHeight: 180 }}
                spellCheck={false}
                placeholder={
                  "version: 1\ntoolchains: [node@24]\nhelpers:\n  db: { plugin: postgres }"
                }
              />
            )}
          </Field>
          <label className="small muted" style={{ display: "flex", gap: 8, alignItems: "center" }}>
            or choose a file
            <input
              type="file"
              accept=".yaml,.yml,text/yaml"
              onChange={async (e) => {
                const f = e.target.files?.[0];
                if (f) setYaml(await f.text());
              }}
            />
          </label>
          <div className="actions">
            <button
              type="submit"
              className="btn btn-p"
              disabled={busy || !name.trim() || !yaml.trim()}
            >
              Import
            </button>
          </div>
        </form>
      </section>
    </div>
  );
}
