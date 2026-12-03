import { resolve } from "node:path";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

const server = process.env.AGENTBOX_SERVER_URL ?? "http://localhost:8420";

export default defineConfig({
  plugins: [react()],
  server: {
    port: 5173,
    proxy: { "/api": { target: server, ws: true }, "/openapi.json": server },
  },
  build: {
    outDir: "dist",
    emptyOutDir: true,
    sourcemap: true,
    rollupOptions: {
      // The app, and the page the service worker shows when the server can't be reached.
      input: {
        main: resolve(import.meta.dirname, "index.html"),
        offline: resolve(import.meta.dirname, "offline.html"),
      },
    },
  },
});
