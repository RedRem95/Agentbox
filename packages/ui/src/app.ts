// agentbox as an installed app (PWA): its own window, the service worker, the install prompt
// and the number of open questions on the app icon.
import type { Question } from "@agentbox/shared";
import { useEffect, useState } from "react";

/** Opened from the home screen or as an installed app, without the browser's bars. */
export function isStandalone(): boolean {
  return (
    window.matchMedia("(display-mode: standalone)").matches ||
    (navigator as { standalone?: boolean }).standalone === true
  );
}

/** `data-display="standalone"` on <html> for the CSS (safe areas, the back button). */
export function watchDisplayMode(): void {
  const mark = () => {
    document.documentElement.dataset.display = isStandalone() ? "standalone" : "browser";
  };
  mark();
  window.matchMedia("(display-mode: standalone)").addEventListener("change", mark);
}

export function useStandalone(): boolean {
  const [on, setOn] = useState(isStandalone);
  useEffect(() => {
    const m = window.matchMedia("(display-mode: standalone)");
    const change = () => setOn(isStandalone());
    m.addEventListener("change", change);
    return () => m.removeEventListener("change", change);
  }, []);
  return on;
}

/** Push, the install prompt and the offline page need HTTPS or localhost. */
export const pwaPossible = () => window.isSecureContext && "serviceWorker" in navigator;

/** Registers the service worker and lets it refresh its copy of the offline page. */
export function registerServiceWorker(): void {
  if (!pwaPossible()) return;
  const register = () => {
    navigator.serviceWorker
      .register("/sw.js", { scope: "/" })
      .then(async () => {
        const reg = await navigator.serviceWorker.ready;
        reg.active?.postMessage("refresh-offline");
      })
      .catch((e) => console.warn(`agentbox: no service worker: ${(e as Error).message}`));
  };
  if (document.readyState === "complete") register();
  else window.addEventListener("load", register, { once: true });
}

interface InstallPrompt extends Event {
  prompt(): Promise<void>;
  userChoice: Promise<{ outcome: "accepted" | "dismissed" }>;
}

let deferred: InstallPrompt | null = null;
const listeners = new Set<() => void>();
const changed = () => {
  for (const l of listeners) l();
};

/** Chrome and Edge offer installing once; the event comes early, so it is caught at start. */
export function catchInstallPrompt(): void {
  window.addEventListener("beforeinstallprompt", (e) => {
    e.preventDefault();
    deferred = e as InstallPrompt;
    changed();
  });
  window.addEventListener("appinstalled", () => {
    deferred = null;
    changed();
  });
}

export type InstallWay = "installed" | "prompt" | "ios" | "menu" | "insecure";

/** How this browser installs agentbox. */
export function useInstall(): { way: InstallWay; install: () => Promise<void> } {
  const [, tick] = useState(0);
  const standalone = useStandalone();
  useEffect(() => {
    const l = () => tick((n) => n + 1);
    listeners.add(l);
    return () => {
      listeners.delete(l);
    };
  }, []);
  const ios = /iPhone|iPad|iPod/.test(navigator.userAgent);
  const way: InstallWay = standalone
    ? "installed"
    : !window.isSecureContext
      ? "insecure"
      : deferred
        ? "prompt"
        : ios
          ? "ios"
          : "menu";
  return {
    way,
    install: async () => {
      if (!deferred) return;
      await deferred.prompt();
      await deferred.userChoice;
      deferred = null;
      changed();
    },
  };
}

/**
 * Open questions on the app icon. Notifications of questions that were answered meanwhile (here,
 * in another browser, by a token) are closed.
 */
export function useAppBadge(open: Question[] | undefined): void {
  const key = open?.map((q) => q.id).join(",");
  // biome-ignore lint/correctness/useExhaustiveDependencies: `key` stands for `open`
  useEffect(() => {
    if (!open) return;
    const nav = navigator as Navigator & {
      setAppBadge?: (n: number) => Promise<void>;
      clearAppBadge?: () => Promise<void>;
    };
    if (open.length) void nav.setAppBadge?.(open.length).catch(() => {});
    else void nav.clearAppBadge?.().catch(() => {});
    if (!pwaPossible()) return;
    const ids = new Set(open.map((q) => q.id));
    void navigator.serviceWorker.getRegistration("/").then(async (reg) => {
      for (const n of (await reg?.getNotifications()) ?? []) {
        const q = (n.data as { question?: number | null } | null)?.question;
        if (typeof q === "number" && !ids.has(q)) n.close();
      }
    });
  }, [key]);
}
