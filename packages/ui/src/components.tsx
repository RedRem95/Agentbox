import type { ProjectStatus } from "@agentbox/shared";
import {
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useId,
  useRef,
  useState,
} from "react";

const ICONS = {
  projects: "M3 7l9-4 9 4-9 4-9-4z M3 7v10l9 4 9-4V7 M12 11v10",
  sessions: "M4 5h16v11H9l-5 4z M8 9h8 M8 12h5",
  tasks: "M10 6h10 M10 12h10 M10 18h10 M4 6l1.5 1.5L8 5 M4 12l1.5 1.5L8 11 M4 18l1.5 1.5L8 17",
  back: "M15 5l-7 7 7 7",
  monitor: "M3 12h4l3-8 4 16 3-8h4",
  settings: "M4 6h10 M18 6h2 M4 12h4 M12 12h8 M4 18h12 M20 18h0 M16 4v4 M10 10v4 M18 16v4",
  plus: "M12 5v14M5 12h14",
  close: "M6 6l12 12M18 6L6 18",
  copy: "M9 9h11v11H9z M5 15H4V4h11v1",
  download: "M12 4v11 M7 10l5 5 5-5 M5 20h14",
  sun: "M12 8a4 4 0 1 0 0 8a4 4 0 1 0 0-8z M12 2v2 M12 20v2 M4.9 4.9l1.4 1.4 M17.7 17.7l1.4 1.4 M2 12h2 M20 12h2 M4.9 19.1l1.4-1.4 M17.7 6.3l1.4-1.4",
  moon: "M20 14.5A8 8 0 0 1 9.5 4a8 8 0 1 0 10.5 10.5z",
  repo: "M6 3h11v18H6a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2z M4 17a2 2 0 0 1 2-2h11",
  send: "M4 12l16-8-6 16-3-7z M11 13l9-9",
  stop: "M7 7h10v10H7z",
  terminal: "M4 5h16v14H4z M7 9l3 3-3 3 M12 15h5",
  code: "M8 7l-5 5 5 5 M16 7l5 5-5 5 M14 4l-4 16",
  chat: "M4 5h16v11H9l-5 4z",
  bell: "M6 16V11a6 6 0 0 1 12 0v5l2 2H4z M10 20a2 2 0 0 0 4 0",
  desktop: "M3 4h18v12H3z M8 20h8 M12 16v4",
  agent: "M8 4h8v4H8z M5 8h14v11H5z M9 12h0 M15 12h0 M9 16h6",
  trash: "M4 7h16 M9 7V4h6v3 M6 7l1 13h10l1-13",
  search: "M11 4a7 7 0 1 0 0 14a7 7 0 1 0 0-14z M20 20l-4.2-4.2",
  knowledge: "M5 4h11a3 3 0 0 1 3 3v13H8a3 3 0 0 1-3-3z M5 17a3 3 0 0 1 3-3h11 M9 8h6",
} as const;
export type IconName = keyof typeof ICONS;

export function Icon({
  name,
  size = 18,
  stroke = 1.8,
}: {
  name: IconName;
  size?: number;
  stroke?: number;
}) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={stroke}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d={ICONS[name]} />
    </svg>
  );
}

/** Isometric cube outline in the accent, its silhouette offset in the secondary colour. */
export function Logo({ size = 32 }: { size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 32 32"
      fill="none"
      strokeWidth="2"
      strokeLinejoin="round"
      strokeLinecap="round"
      aria-hidden="true"
    >
      <path
        d="M16 3.5l10.5 6v13L16 28.5 5.5 22.5v-13z"
        stroke="var(--hot)"
        transform="translate(-1.5 1)"
        opacity="0.85"
      />
      <path
        d="M16 3.5l10.5 6v13L16 28.5 5.5 22.5v-13z M5.5 9.5L16 15.5l10.5-6 M16 15.5v13"
        stroke="var(--accent)"
      />
    </svg>
  );
}

export function Wordmark({ size, cursor = true }: { size?: number; cursor?: boolean }) {
  return (
    <span className="brand" style={size ? { fontSize: size } : undefined}>
      agent<b>box</b>
      {cursor && <span className="cursor" />}
    </span>
  );
}

const STATUS: Record<ProjectStatus, { label: string; cls: string; dot: string }> = {
  stopped: { label: "Stopped", cls: "pill-stopped", dot: "" },
  starting: { label: "Starting", cls: "pill-accent", dot: "dot-accent dot-pulse" },
  running: { label: "Running", cls: "pill-running", dot: "dot-ok" },
  stopping: { label: "Stopping", cls: "pill-warn", dot: "dot-warn dot-pulse" },
  error: { label: "Error", cls: "pill-warn", dot: "dot-bad" },
};

/**
 * A project's state as a dot: stopped (grey), starting and stopping (pulsing), running (green),
 * an error (red), and an agent waiting for an answer (hot) above all but an error.
 */
export function ProjectDot({ status, waiting }: { status: ProjectStatus; waiting?: boolean }) {
  const ask = waiting && status !== "error";
  const s = STATUS[status];
  const label = ask ? "Waiting for you" : s.label;
  return (
    <span
      className={`dot ${ask ? "dot-hot" : s.dot}`}
      role="img"
      aria-label={label}
      title={label}
    />
  );
}

export function StatusPill({ status }: { status: ProjectStatus }) {
  const s = STATUS[status];
  return (
    <span className={`pill ${s.cls}`}>
      <span className={`dot ${s.dot}`} />
      {s.label}
    </span>
  );
}

export function Field({
  label,
  hint,
  error,
  children,
}: {
  label: string;
  hint?: ReactNode;
  error?: string | null;
  children: (id: string) => ReactNode;
}) {
  const id = useId();
  return (
    <div className="field">
      <label htmlFor={id} className="label">
        {label}
      </label>
      {children(id)}
      {error ? (
        <span className="field-hint" style={{ color: "var(--bad)" }} role="alert">
          {error}
        </span>
      ) : hint ? (
        <span className="field-hint">{hint}</span>
      ) : null}
    </div>
  );
}

export function Switch({
  checked,
  onChange,
  label,
}: {
  checked: boolean;
  onChange: (v: boolean) => void;
  label: string;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      className="switch"
      onClick={() => onChange(!checked)}
    >
      <span className="knob" />
    </button>
  );
}

/** Slides in from the right on desktop and up from the bottom on phones. */
export function Sheet({
  title,
  onClose,
  children,
  footer,
  wide,
}: {
  title: string;
  onClose: () => void;
  children: ReactNode;
  footer?: ReactNode;
  /** For side-by-side content (comparisons). */
  wide?: boolean;
}) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const prev = document.activeElement as HTMLElement | null;
    const first = ref.current?.querySelector<HTMLElement>(
      "input, textarea, select, button:not([data-close])",
    );
    first?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    document.addEventListener("keydown", onKey);
    const overflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => {
      document.removeEventListener("keydown", onKey);
      document.body.style.overflow = overflow;
      prev?.focus?.();
    };
  }, [onClose]);
  return (
    <div className="sheet-bg">
      <button
        type="button"
        className="sheet-scrim"
        aria-label="Close"
        tabIndex={-1}
        onClick={onClose}
      />
      <div
        ref={ref}
        role="dialog"
        aria-modal="true"
        aria-label={title}
        className={wide ? "sheet sheet-wide" : "sheet"}
      >
        <div className="sheet-head">
          <h2>{title}</h2>
          <button
            type="button"
            data-close
            onClick={onClose}
            aria-label="Close"
            className="icon-btn"
            style={{ border: 0 }}
          >
            <Icon name="close" size={20} stroke={2} />
          </button>
        </div>
        <div className="sheet-body">{children}</div>
        {footer && <div className="sheet-foot">{footer}</div>}
      </div>
    </div>
  );
}

type ToastMsg = { text: string; bad?: boolean; id: number };
const ToastContext = createContext<(text: string, bad?: boolean) => void>(() => {});

export function ToastProvider({ children }: { children: ReactNode }) {
  const [msg, setMsg] = useState<ToastMsg | null>(null);
  const show = useCallback((text: string, bad?: boolean) => {
    setMsg({ text, bad, id: Date.now() });
  }, []);
  useEffect(() => {
    if (!msg) return;
    const t = setTimeout(() => setMsg(null), msg.bad ? 6000 : 3500);
    return () => clearTimeout(t);
  }, [msg]);
  return (
    <ToastContext.Provider value={show}>
      {children}
      {msg && (
        <div role="status" className={`toast ${msg.bad ? "toast-bad" : ""}`} key={msg.id}>
          {msg.text}
        </div>
      )}
    </ToastContext.Provider>
  );
}

export const useToast = () => useContext(ToastContext);

export function ErrorAlert({ error }: { error: unknown }) {
  if (!error) return null;
  return (
    <div role="alert" className="alert alert-bad">
      {error instanceof Error ? error.message : String(error)}
    </div>
  );
}

export function Spinner() {
  return <span className="spinner" aria-hidden="true" />;
}

export function shortCommit(c: string | null | undefined) {
  return c ? c.slice(0, 7) : "";
}

export function ago(iso: string): string {
  const s = Math.round((Date.now() - Date.parse(iso)) / 1000);
  if (s < 60) return "just now";
  const m = Math.round(s / 60);
  if (m < 60) return `${m} min ago`;
  const h = Math.round(m / 60);
  if (h < 24) return `${h} h ago`;
  const d = Math.round(h / 24);
  return d === 1 ? "yesterday" : `${d} days ago`;
}
