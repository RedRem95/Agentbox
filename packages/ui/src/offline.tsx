// The page the service worker shows when the server can't be reached (public/sw.js). It is
// cached with its files, so it can't call the API; it only checks whether the server is back.
import "@fontsource/chakra-petch/600.css";
import "@fontsource/inter/400.css";
import "./styles/tokens.css";
import "./styles/app.css";
import { StrictMode, useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { Logo, Wordmark } from "./components.tsx";
import { ACCENTS, syncThemeColor } from "./theme.ts";

try {
  const t = localStorage.getItem("agentbox.theme");
  const a = localStorage.getItem("agentbox.accent");
  if (t === "dark" || t === "light") document.documentElement.dataset.theme = t;
  if (ACCENTS.some((x) => x.id === a)) document.documentElement.dataset.accent = a ?? "";
} catch {
  // storage blocked: defaults from the HTML
}
syncThemeColor();

const EVERY_MS = 5000;

function Offline() {
  const [checked, setChecked] = useState<Date | null>(null);
  const [checking, setChecking] = useState(false);
  const check = async () => {
    setChecking(true);
    try {
      const r = await fetch("/api/v1/health", { cache: "no-store" });
      if (r.ok) {
        location.reload();
        return;
      }
    } catch {
      // still gone
    }
    setChecked(new Date());
    setChecking(false);
  };
  useEffect(() => {
    const t = setInterval(() => void check(), EVERY_MS);
    const online = () => void check();
    window.addEventListener("online", online);
    return () => {
      clearInterval(t);
      window.removeEventListener("online", online);
    };
  });
  return (
    <main className="offline">
      <section className="card stack" style={{ gap: 14 }}>
        <div className="inline" style={{ gap: 10 }}>
          <Logo size={30} />
          <Wordmark size={18} cursor={false} />
        </div>
        <span className="kicker">{"// offline"}</span>
        <h1 className="h1">Can't reach agentbox</h1>
        <p className="muted" style={{ margin: 0 }}>
          The server doesn't answer, or this device has no connection. agentbox checks every few
          seconds and opens again as soon as the server is back. Your boxes keep running.
        </p>
        <div className="actions">
          <button type="button" className="btn btn-p" disabled={checking} onClick={check}>
            Try again
          </button>
        </div>
        {checked && (
          <span className="small muted">Last checked {checked.toLocaleTimeString()}</span>
        )}
      </section>
    </main>
  );
}

const root = document.getElementById("root");
if (root) {
  createRoot(root).render(
    <StrictMode>
      <Offline />
    </StrictMode>,
  );
}
