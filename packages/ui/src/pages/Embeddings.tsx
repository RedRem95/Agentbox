import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { api } from "../api.ts";
import { ago, ErrorAlert, Field, Spinner, useToast } from "../components.tsx";

/**
 * Settings › General › Embeddings (docs/CONCEPTS.md › Embeddings): an optional external API that
 * lets search find notes by meaning. Without it, search is full-text.
 */
export function EmbeddingsCard() {
  const qc = useQueryClient();
  const toast = useToast();
  const view = useQuery({
    queryKey: ["embeddings"],
    queryFn: api.embeddings,
    refetchInterval: (q) =>
      q.state.data && q.state.data.status.embedded < q.state.data.status.sections ? 3000 : false,
  });
  const [baseUrl, setBaseUrl] = useState("");
  const [model, setModel] = useState("");
  const [dimensions, setDimensions] = useState("");
  const [key, setKey] = useState("");
  const [error, setError] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (!view.data) return;
    setBaseUrl(view.data.baseUrl ?? "");
    setModel(view.data.model ?? "");
    setDimensions(view.data.dimensions ? String(view.data.dimensions) : "");
  }, [view.data]);
  const save = async (off = false) => {
    setBusy(true);
    setError(null);
    try {
      const next = await api.setEmbeddings(
        off
          ? { baseUrl: null, model: null }
          : {
              baseUrl: baseUrl.trim(),
              model: model.trim(),
              dimensions: dimensions.trim() ? Number(dimensions) : null,
              ...(key.trim() ? { apiKey: key.trim() } : {}),
            },
      );
      qc.setQueryData(["embeddings"], next);
      setKey("");
      toast(off ? "Search by meaning is off" : "Saved; notes are being embedded");
    } catch (e) {
      setError(e);
    } finally {
      setBusy(false);
    }
  };
  if (!view.data) return <Spinner />;
  const v = view.data;
  const on = !!v.baseUrl && !!v.model;
  return (
    <section className="card">
      <h2 className="h2">Embeddings</h2>
      <span className="small muted">
        Optional: an embedding API lets search find notes by meaning, not only by their words. Any
        OpenAI-compatible endpoint works (OpenAI, Mistral, Ollama, LM Studio, vLLM). Note text is
        sent there; a local one (Ollama, LM Studio) keeps it in your network. Without it, search is
        full-text.
      </span>
      {on && (
        <span className="small">
          {v.status.embedded} of {v.status.sections} note sections embedded
          {v.status.lastRunAt ? ` · last run ${ago(v.status.lastRunAt)}` : ""}
          {v.status.error && <span style={{ color: "var(--bad)" }}> · {v.status.error}</span>}
        </span>
      )}
      <form
        className="stack"
        style={{ gap: 12 }}
        onSubmit={(e) => {
          e.preventDefault();
          void save();
        }}
      >
        <div className="fields">
          <Field label="API base URL">
            {(id) => (
              <input
                id={id}
                className="input mono"
                value={baseUrl}
                placeholder="https://api.openai.com/v1"
                onChange={(e) => setBaseUrl(e.target.value)}
                autoComplete="off"
                spellCheck={false}
              />
            )}
          </Field>
          <Field label="Model">
            {(id) => (
              <input
                id={id}
                className="input mono"
                value={model}
                placeholder="text-embedding-3-small"
                onChange={(e) => setModel(e.target.value)}
                autoComplete="off"
                spellCheck={false}
              />
            )}
          </Field>
        </div>
        <div className="fields">
          <Field
            label="API key"
            hint={
              v.hasKey
                ? "A key is stored; leave empty to keep it."
                : "Not needed for local servers."
            }
          >
            {(id) => (
              <input
                id={id}
                className="input mono"
                type="password"
                value={key}
                placeholder={v.hasKey ? "••••••••" : ""}
                onChange={(e) => setKey(e.target.value)}
                autoComplete="off"
              />
            )}
          </Field>
          <Field label="Dimensions" hint="Optional, for models that can shorten their vectors.">
            {(id) => (
              <input
                id={id}
                className="input mono"
                inputMode="numeric"
                value={dimensions}
                placeholder="the model's own"
                onChange={(e) => setDimensions(e.target.value.replace(/\D/g, ""))}
              />
            )}
          </Field>
        </div>
        <ErrorAlert error={error} />
        <div className="actions">
          {on && (
            <>
              <button type="button" className="btn" disabled={busy} onClick={() => void save(true)}>
                Switch off
              </button>
              <button
                type="button"
                className="btn"
                disabled={busy}
                onClick={async () => {
                  const r = await api.testEmbeddings();
                  toast(r.ok ? `Works: ${r.dimensions} dimensions` : (r.error ?? "Failed"), !r.ok);
                }}
              >
                Test
              </button>
            </>
          )}
          <button
            type="submit"
            className="btn btn-p"
            disabled={busy || !baseUrl.trim() || !model.trim()}
          >
            {busy && <Spinner />} Save
          </button>
        </div>
      </form>
    </section>
  );
}
