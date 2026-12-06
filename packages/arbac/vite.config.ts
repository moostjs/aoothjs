import { defineConfig } from "vite-plus";

export default defineConfig({
  test: {
    // per-package fs module cache: parallel `vp run … test` runs no longer clear one shared dir
    fsModuleCachePath: "node_modules/.vitest-cache",
  },
  pack: {
    deps: {
      // tsdown <0.23 compatibility: resolve external dependency subpaths.
      // Remove to preserve subpath imports as written (the new default).
      // https://tsdown.dev/options/dependencies#deps-resolvedepsubpath
      resolveDepSubpath: true,
    },
    dts: true,
    format: ["esm", "cjs"],
  },
});
