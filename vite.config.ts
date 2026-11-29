import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import { desktopLicenses } from "./scripts/license-plugin";

const licenses = desktopLicenses();
export default defineConfig({
  root: "apps/desktop",
  plugins: [react(), ...licenses.plugins],
  worker: { format: "es", plugins: licenses.workerPlugins },
  optimizeDeps: { exclude: ["@jsquash/webp"] },
  clearScreen: false,
  server: { host: "127.0.0.1", port: 1420, strictPort: true },
});
