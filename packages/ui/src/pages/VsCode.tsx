import type { BoxStatus, Project } from "@agentbox/shared";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { api } from "../api.ts";
import { Icon, Switch, useToast } from "../components.tsx";
import { boxHost } from "./Box.tsx";

/** Editors that open a Remote-SSH link: [URL scheme, name]. */
const EDITORS = [
  ["vscode", "VS Code"],
  ["vscode-insiders", "VS Code Insiders"],
  ["cursor", "Cursor"],
  ["windsurf", "Windsurf"],
  ["vscodium", "VSCodium"],
] as const;
export type Editor = (typeof EDITORS)[number][0];
const EDITOR_KEY = "agentbox.editor";

function savedEditor(): Editor {
  try {
    const v = localStorage.getItem(EDITOR_KEY);
    if (EDITORS.some(([s]) => s === v)) return v as Editor;
  } catch {
    // no storage: the default
  }
  return "vscode";
}

const hex = (s: string) =>
  [...new TextEncoder().encode(s)].map((b) => b.toString(16).padStart(2, "0")).join("");

/**
 * A Remote-SSH link that opens the box's /src. The host is hex-encoded JSON, the form Remote-SSH
 * (and open-remote-ssh in VSCodium) reads, so it carries the port and needs no ssh config.
 */
export function remoteSshUrl(editor: string, host: string, port: number, folder = "/src"): string {
  const dest = hex(JSON.stringify({ hostName: host, user: "dev", port }));
  return `${editor}://vscode-remote/ssh-remote+${dest}${folder}`;
}

/** The entry for ~/.ssh/config, for editors that only connect to named hosts. */
export function sshConfig(alias: string, host: string, port: number): string {
  return `Host ${alias}\n  HostName ${host}\n  Port ${port}\n  User dev`;
}

/** The editor this browser opens Remote-SSH links in, remembered across pages. */
export function useEditor(): [Editor, (v: Editor) => void] {
  const [editor, setEditor] = useState<Editor>(savedEditor);
  return [
    editor,
    (v) => {
      setEditor(v);
      try {
        localStorage.setItem(EDITOR_KEY, v);
      } catch {
        // remembered for this page only
      }
    },
  ];
}

/** Project › Overview › Connect: open the box in VS Code (or a fork) over SSH. */
export function OpenInEditor({
  editor,
  box,
  port,
}: {
  editor: Editor;
  box: BoxStatus;
  port: number;
}) {
  const name = EDITORS.find(([s]) => s === editor)?.[1] ?? "VS Code";
  return (
    <a className="btn" href={remoteSshUrl(editor, boxHost(box), port)}>
      <Icon name="code" size={16} /> {name}
    </a>
  );
}

/** Which editor "Open in VS Code" uses. */
export function EditorPicker({
  editor,
  onChange,
}: {
  editor: Editor;
  onChange: (v: Editor) => void;
}) {
  return (
    <label className="editor-pick">
      <span className="muted small">Remote-SSH editor</span>
      <select className="input" value={editor} onChange={(e) => onChange(e.target.value as Editor)}>
        {EDITORS.map(([s, label]) => (
          <option key={s} value={s}>
            {label}
          </option>
        ))}
      </select>
    </label>
  );
}

/** Project › General: whether the project offers VS Code over Remote-SSH. Applies right away. */
export function VsCodeCard({ p }: { p: Project }) {
  const qc = useQueryClient();
  const toast = useToast();
  const save = useMutation({
    mutationFn: (remote: boolean) => api.patchProject(p.id, { vscode: { ...p.vscode, remote } }),
    onSuccess: (x) => qc.setQueryData(["project", p.id], x),
    onError: (e) => toast(e.message, true),
  });
  return (
    <section className="card">
      <h2 className="h2">VS Code</h2>
      <div className="check-row">
        <span className="stack">
          <strong>Open in VS Code</strong>
          <span className="small muted">
            VS Code, Cursor or VSCodium on your computer works in the box over its SSH port, with
            Remote-SSH. Uses your SSH key from Settings.
          </span>
        </span>
        <Switch
          label="Open in VS Code"
          checked={p.vscode.remote}
          onChange={(v) => save.mutate(v)}
        />
      </div>
    </section>
  );
}
