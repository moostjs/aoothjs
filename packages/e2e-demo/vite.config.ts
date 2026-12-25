import atscriptVite from "unplugin-atscript/vite";
import vue from "@vitejs/plugin-vue";
import { moostVite } from "@moostjs/vite";
import unocss from "@unocss/vite";
import { defineConfig } from "vite-plus";

// Vitest also evaluates this config and runs every plugin's `configureServer`.
// moost-vite's configureServer imports `/src/main.ts`, which calls `buildApp`
// (binds the HTTP port, opens the SQLite db) — fine in dev, fatal in tests
// because the harness calls buildApp itself. Skip moost-vite under vitest.
// Playwright gets the same escape hatch (PLAYWRIGHT=1) — defensive, in case
// a future playwright run ever evaluates this file directly.
// vite-node script runs (src/scripts/*) evaluate this config too — without a
// guard, moost-vite's configureServer boots a SECOND app from `/src/main.ts`
// alongside the script's own `buildApp`, loading a duplicate moost copy via
// the dep optimizer (moost warns about exactly this). The package
// scripts set SKIP_MOOST_VITE=1.
const isVitest = !!process.env.VITEST;
const isPlaywright = process.env.PLAYWRIGHT === "1";
const isScriptRun = process.env.SKIP_MOOST_VITE === "1";
const skipMoostVite = isVitest || isPlaywright || isScriptRun;

export default defineConfig({
  server: {
    port: 3001,
    // Behind a tunnel the browser asks for the host of `PUBLIC_URL`.
    allowedHosts: process.env.PUBLIC_URL ? [new URL(process.env.PUBLIC_URL).hostname] : [],
  },
  // Vitest picks up any *.spec.ts under the package by default. Playwright
  // specs live in `test-e2e/` and use `@playwright/test`'s incompatible
  // `test()` runner — exclude them from `vp test` (vitest) so they only run
  // under `pnpm test:e2e`.
  test: {
    // Vitest v4 compatibility: preserve mock call history.
    // Remove after tests no longer rely on calls from setup or earlier tests.
    // https://viteplus.dev/guide/vitest-v5#remove-unneeded-compatibility-settings
    // https://vitest.dev/guide/migration/#clearmocks-is-enabled-by-default
    clearMocks: false,
    exclude: ["test-e2e/**", "node_modules/**", "dist/**"],
    // This package's tests are Playwright (`test-e2e/`, run via `pnpm test:e2e`);
    // it ships no vitest specs, so a recursive `vp test` must not fail it.
    passWithNoTests: true,
    // per-package fs module cache: parallel `vp run … test` runs no longer clear one shared dir
    fsModuleCachePath: "node_modules/.vitest-cache",
  },
  // Dev-only: bundle packages that ship raw `.as` source so unplugin-atscript
  // can transform them.
  ssr: {
    noExternal: [/^@aooth\//, /^@atscript\//, /^vunor($|\/)/],
  },
  plugins: [
    atscriptVite(),
    unocss(),
    vue(),
    // No `prefix` — the existing backend mounts controllers at root-level
    // paths (e.g. `@Controller("auth")` → `/auth/...`). Letting moost-vite
    // forward every unmatched request to Moost preserves those paths for the
    // e2e tests which keep importing `buildApp` from `src/app.ts` directly.
    ...(skipMoostVite
      ? []
      : [
          moostVite({
            entry: "/src/main.ts",
            middleware: true,
            ssrEntry: "/src/ui/entry-server.ts",
          }),
        ]),
  ],
});
