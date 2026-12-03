import { useQuery, useQueryClient } from "@tanstack/react-query";
import { type FormEvent, type ReactNode, useState } from "react";
import { api } from "../api.ts";
import { ErrorAlert, Field, Logo, Spinner, Wordmark } from "../components.tsx";
import { passkeysSupported, signInWithPasskey } from "./Access.tsx";

export function AuthGate({ children }: { children: ReactNode }) {
  const auth = useQuery({ queryKey: ["auth"], queryFn: api.authState, staleTime: 60_000 });
  if (auth.isPending) {
    return (
      <div className="auth-wrap">
        <Spinner />
      </div>
    );
  }
  if (auth.isError) {
    return (
      <div className="auth-wrap">
        <div className="card auth-card">
          <ErrorAlert error={auth.error} />
          <button type="button" className="btn" onClick={() => auth.refetch()}>
            Try again
          </button>
        </div>
      </div>
    );
  }
  if (auth.data.setupRequired) return <SetupForm />;
  if (!auth.data.user) return <LoginForm />;
  return <>{children}</>;
}

function AuthCard({
  kicker,
  title,
  children,
}: {
  kicker: string;
  title: string;
  children: ReactNode;
}) {
  return (
    <div className="auth-wrap">
      <div className="card auth-card">
        <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
          <Logo size={36} />
          <div className="stack" style={{ gap: 5 }}>
            <Wordmark size={20} />
            <span className="kicker">{kicker}</span>
          </div>
        </div>
        <h1 className="h1" style={{ fontSize: 22 }}>
          {title}
        </h1>
        {children}
      </div>
    </div>
  );
}

function LoginForm() {
  const qc = useQueryClient();
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);
  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await api.login(username, password);
      await qc.invalidateQueries();
    } catch (err) {
      setError(err);
    } finally {
      setBusy(false);
    }
  }
  return (
    <AuthCard kicker="// sign in" title="Sign in">
      <form onSubmit={submit} className="stack" style={{ gap: 14 }}>
        <Field label="User">
          {(id) => (
            <input
              id={id}
              className="input"
              autoComplete="username"
              value={username}
              onChange={(e) => setUsername(e.target.value)}
              required
            />
          )}
        </Field>
        <Field label="Password">
          {(id) => (
            <input
              id={id}
              className="input"
              type="password"
              autoComplete="current-password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              required
            />
          )}
        </Field>
        <ErrorAlert error={error} />
        <button type="submit" className="btn btn-p" disabled={busy}>
          {busy && <Spinner />} Sign in
        </button>
        {passkeysSupported() && (
          <button
            type="button"
            className="btn"
            disabled={busy}
            onClick={async () => {
              setBusy(true);
              setError(null);
              try {
                await signInWithPasskey();
                await qc.invalidateQueries();
              } catch (err) {
                if ((err as Error).name !== "NotAllowedError") setError(err);
              } finally {
                setBusy(false);
              }
            }}
          >
            Sign in with a passkey
          </button>
        )}
      </form>
    </AuthCard>
  );
}

function SetupForm() {
  const qc = useQueryClient();
  const [code, setCode] = useState("");
  const [username, setUsername] = useState("admin");
  const [password, setPassword] = useState("");
  const [error, setError] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);
  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await api.setup(code, username, password);
      await qc.invalidateQueries();
    } catch (err) {
      setError(err);
    } finally {
      setBusy(false);
    }
  }
  return (
    <AuthCard kicker="// first start" title="Set up agentbox">
      <p className="muted">Create the admin account.</p>
      <form onSubmit={submit} className="stack" style={{ gap: 14 }}>
        <Field label="Setup code" hint="Printed in the server log">
          {(id) => (
            <input
              id={id}
              className="input mono"
              autoComplete="one-time-code"
              value={code}
              onChange={(e) => setCode(e.target.value)}
              required
            />
          )}
        </Field>
        <Field label="User">
          {(id) => (
            <input
              id={id}
              className="input"
              autoComplete="username"
              value={username}
              onChange={(e) => setUsername(e.target.value)}
              required
            />
          )}
        </Field>
        <Field label="Password" hint="At least 12 characters">
          {(id) => (
            <input
              id={id}
              className="input"
              type="password"
              autoComplete="new-password"
              minLength={12}
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              required
            />
          )}
        </Field>
        <ErrorAlert error={error} />
        <button type="submit" className="btn btn-p" disabled={busy}>
          {busy && <Spinner />} Create admin
        </button>
      </form>
    </AuthCard>
  );
}
