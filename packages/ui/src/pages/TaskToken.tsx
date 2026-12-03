import { useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { api } from "../api.ts";
import { useToast } from "../components.tsx";

/** Settings › Tasks: the GitHub token the server watches reviews with. */
export function GithubTokenCard({ set }: { set: boolean }) {
  const qc = useQueryClient();
  const toast = useToast();
  const [value, setValue] = useState("");
  const save = async (v: string | null) => {
    try {
      qc.setQueryData(["task-settings"], await api.setGithubToken(v));
      setValue("");
      toast(v ? "Token saved" : "Token removed");
    } catch (e) {
      toast((e as Error).message, true);
    }
  };
  return (
    <section className="card">
      <h2 className="h2">Watching reviews</h2>
      <span className="small muted">
        Tasks in review are looked at every few minutes. With a GitHub token that may read pull
        requests (a fine-grained token with "Pull requests: read" and "Checks: read"), the server
        asks GitHub itself and the box can be off meanwhile; it starts again when there is feedback.
        Without one, gh in the box asks, only while the box runs. The token is stored encrypted and
        only sent to GitHub.
      </span>
      {set ? (
        <div className="inline">
          <span className="small grow">A token is stored.</span>
          <button type="button" className="btn" onClick={() => void save(null)}>
            Remove
          </button>
        </div>
      ) : (
        <div className="inline">
          <input
            className="input mono grow"
            type="password"
            aria-label="GitHub token"
            placeholder="github_pat_…"
            value={value}
            onChange={(e) => setValue(e.target.value)}
          />
          <button
            type="button"
            className="btn"
            disabled={value.trim().length < 10}
            onClick={() => void save(value)}
          >
            Save
          </button>
        </div>
      )}
    </section>
  );
}
